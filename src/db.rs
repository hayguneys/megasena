//! SQLite storage. One connection behind a mutex is plenty for a ~30-person
//! pool and keeps every write serialised.
//!
//! Different people may choose the same number; within one entry a number
//! appears only once (`PRIMARY KEY (participant_id, number)`).

use std::{path::Path, sync::Mutex, time::Duration};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};

use crate::{history::Draw, validate::MAX_NUMBER};

/// Stored in `PRAGMA user_version`; bump it when the schema changes.
/// 1: `picks.number` was the primary key (each number had a single owner).
/// 2: numbers may repeat between participants.
/// 3: `participants.cotas`, the number of shares each person takes.
const SCHEMA_VERSION: i64 = 3;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS participants (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL,
    phone      TEXT    NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    cotas      INTEGER NOT NULL DEFAULT 0 CHECK (cotas BETWEEN 0 AND 100)
);
CREATE TABLE IF NOT EXISTS picks (
    participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    number         INTEGER NOT NULL CHECK (number BETWEEN 1 AND 60),
    PRIMARY KEY (participant_id, number)
);
CREATE INDEX IF NOT EXISTS picks_by_number ON picks(number);
CREATE TABLE IF NOT EXISTS draws (
    contest   INTEGER PRIMARY KEY,
    draw_date TEXT    NOT NULL,
    n1 INTEGER NOT NULL, n2 INTEGER NOT NULL, n3 INTEGER NOT NULL,
    n4 INTEGER NOT NULL, n5 INTEGER NOT NULL, n6 INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS draws_by_date ON draws(draw_date);
";

pub struct Db {
    conn: Mutex<Connection>,
}

#[derive(Debug, Clone)]
pub struct Entry {
    pub id: i64,
    pub name: String,
    /// 11 digits, no formatting.
    pub phone: String,
    /// Sorted ascending.
    pub numbers: Vec<u8>,
    /// Shares taken (0 to `MAX_COTAS`).
    pub cotas: u8,
    /// Unix seconds.
    pub created_at: i64,
}

#[derive(Debug)]
pub enum CreateOutcome {
    Created(Entry),
    PhoneExists,
}

impl Db {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        Self::init(Connection::open(path)?)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> rusqlite::Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> rusqlite::Result<Self> {
        conn.busy_timeout(Duration::from_secs(5))?;
        let _mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;")?;
        migrate(&mut conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// How many people chose each number; index 0 is number 01.
    pub fn pick_counts(&self) -> rusqlite::Result<Vec<u32>> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("SELECT number, COUNT(*) FROM picks GROUP BY number")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?;
        let mut counts = vec![0u32; usize::from(MAX_NUMBER)];
        for row in rows {
            let (number, count) = row?;
            let slot = usize::try_from(number - 1)
                .ok()
                .and_then(|i| counts.get_mut(i));
            if let Some(slot) = slot {
                *slot = u32::try_from(count).unwrap_or(u32::MAX);
            }
        }
        Ok(counts)
    }

    pub fn participant_count(&self) -> rusqlite::Result<i64> {
        self.lock()
            .query_row("SELECT COUNT(*) FROM participants", [], |r| r.get(0))
    }

    /// Registers an entry atomically. `numbers` must already be validated.
    pub fn create_entry(
        &self,
        name: &str,
        phone: &str,
        cotas: u8,
        numbers: &[u8],
        now: i64,
    ) -> rusqlite::Result<CreateOutcome> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

        let phone_used: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM participants WHERE phone = ?1)",
            [phone],
            |r| r.get(0),
        )?;
        if phone_used {
            return Ok(CreateOutcome::PhoneExists);
        }

        tx.execute(
            "INSERT INTO participants (name, phone, cotas, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![name, phone, cotas, now],
        )?;
        let id = tx.last_insert_rowid();
        {
            let mut stmt =
                tx.prepare("INSERT INTO picks (participant_id, number) VALUES (?1, ?2)")?;
            for &n in numbers {
                stmt.execute(params![id, i64::from(n)])?;
            }
        }
        tx.commit()?;

        Ok(CreateOutcome::Created(Entry {
            id,
            name: name.to_owned(),
            phone: phone.to_owned(),
            numbers: numbers.to_vec(),
            cotas,
            created_at: now,
        }))
    }

    /// All entries, oldest first.
    pub fn list_entries(&self) -> rusqlite::Result<Vec<Entry>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT p.id, p.name, p.phone, p.created_at, COALESCE(GROUP_CONCAT(k.number), ''), p.cotas
               FROM participants p
               LEFT JOIN picks k ON k.participant_id = p.id
              GROUP BY p.id
              ORDER BY p.created_at, p.id",
        )?;
        let rows = stmt.query_map([], |r| {
            let joined: String = r.get(4)?;
            let mut numbers: Vec<u8> = joined.split(',').filter_map(|s| s.parse().ok()).collect();
            numbers.sort_unstable();
            Ok(Entry {
                id: r.get(0)?,
                name: r.get(1)?,
                phone: r.get(2)?,
                created_at: r.get(3)?,
                numbers,
                cotas: r.get(5)?,
            })
        })?;
        rows.collect()
    }

    /// Deletes an entry and its numbers (ON DELETE CASCADE).
    pub fn delete_entry(&self, id: i64) -> rusqlite::Result<bool> {
        Ok(self
            .lock()
            .execute("DELETE FROM participants WHERE id = ?1", [id])?
            > 0)
    }

    /// Inserts draws that aren't stored yet; returns how many were new.
    pub fn insert_draws(&self, draws: &[Draw]) -> rusqlite::Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let mut inserted = 0;
        {
            let mut stmt = tx.prepare(
                "INSERT OR IGNORE INTO draws (contest, draw_date, n1, n2, n3, n4, n5, n6)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;
            for d in draws {
                let n = d.numbers;
                inserted += stmt.execute(params![
                    d.contest, d.date, n[0], n[1], n[2], n[3], n[4], n[5]
                ])?;
            }
        }
        tx.commit()?;
        Ok(inserted)
    }

    pub fn max_contest(&self) -> rusqlite::Result<Option<i64>> {
        self.lock()
            .query_row("SELECT MAX(contest) FROM draws", [], |r| r.get(0))
    }

    /// Draws on or after `since` ("YYYY-MM-DD"), by contest number.
    pub fn draws_since(&self, since: &str) -> rusqlite::Result<Vec<Draw>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT contest, draw_date, n1, n2, n3, n4, n5, n6
               FROM draws WHERE draw_date >= ?1 ORDER BY contest",
        )?;
        let rows = stmt.query_map([since], |r| {
            Ok(Draw {
                contest: r.get(0)?,
                date: r.get(1)?,
                numbers: [
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ],
            })
        })?;
        rows.collect()
    }
}

/// Creates the schema and upgrades older databases in place, keeping every
/// entry: version 1's `picks` table is rebuilt with the new key, and
/// `participants` gains the `cotas` column (0 for existing entries).
fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version >= SCHEMA_VERSION {
        return Ok(());
    }
    let tx = conn.transaction()?;
    // Below version 2, an existing `picks` table can only be the version-1 one.
    let v1_picks = version < 2 && table_exists(&tx, "picks")?;
    if v1_picks {
        tx.execute_batch("ALTER TABLE picks RENAME TO picks_v1;")?;
    }
    let old_participants = table_exists(&tx, "participants")?;
    tx.execute_batch(SCHEMA)?;
    if v1_picks {
        tx.execute_batch(
            "INSERT INTO picks (participant_id, number) SELECT participant_id, number FROM picks_v1;
             DROP TABLE picks_v1;",
        )?;
        log!(
            "INFO",
            "banco atualizado: as dezenas agora podem se repetir entre participantes"
        );
    }
    let has_cotas: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('participants') WHERE name = 'cotas')",
        [],
        |r| r.get(0),
    )?;
    if old_participants && !has_cotas {
        tx.execute_batch(
            "ALTER TABLE participants
               ADD COLUMN cotas INTEGER NOT NULL DEFAULT 0 CHECK (cotas BETWEEN 0 AND 100);",
        )?;
        log!(
            "INFO",
            "banco atualizado: participações agora guardam as cotas"
        );
    }
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
    tx.commit()
}

fn table_exists(conn: &Connection, name: &str) -> rusqlite::Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
            [name],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn created(o: CreateOutcome) -> Entry {
        match o {
            CreateOutcome::Created(e) => e,
            other => panic!("esperava Created, veio {other:?}"),
        }
    }

    #[test]
    fn numbers_can_repeat_across_participants() {
        let db = Db::open_in_memory().unwrap();
        let ana = created(
            db.create_entry("Ana", "81999990001", 1, &[5, 12, 33], 1)
                .unwrap(),
        );
        assert_eq!(ana.numbers, vec![5, 12, 33]);
        let bia = created(
            db.create_entry("Bia", "81999990002", 1, &[1, 12, 33, 40], 2)
                .unwrap(),
        );
        assert_eq!(bia.numbers, vec![1, 12, 33, 40]);

        assert_eq!(db.participant_count().unwrap(), 2);
        let counts = db.pick_counts().unwrap();
        assert_eq!(counts.len(), 60);
        assert_eq!(
            (counts[0], counts[4], counts[11], counts[32], counts[39]),
            (1, 1, 2, 2, 1)
        );
        assert_eq!(counts.iter().sum::<u32>(), 7);
    }

    #[test]
    fn one_entry_per_phone() {
        let db = Db::open_in_memory().unwrap();
        created(db.create_entry("Ana", "81999990001", 1, &[5], 1).unwrap());
        assert!(matches!(
            db.create_entry("Outra Ana", "81999990001", 1, &[6], 2)
                .unwrap(),
            CreateOutcome::PhoneExists
        ));
        assert_eq!(db.participant_count().unwrap(), 1);
    }

    #[test]
    fn delete_removes_the_entry_numbers_only() {
        let db = Db::open_in_memory().unwrap();
        let ana = created(
            db.create_entry("Ana", "81999990001", 1, &[5, 6], 1)
                .unwrap(),
        );
        created(
            db.create_entry("Bia", "81999990002", 1, &[6, 7], 2)
                .unwrap(),
        );
        assert!(db.delete_entry(ana.id).unwrap());
        assert!(!db.delete_entry(ana.id).unwrap());
        let counts = db.pick_counts().unwrap();
        assert_eq!((counts[4], counts[5], counts[6]), (0, 1, 1));
        let list = db.list_entries().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "Bia");
        assert_eq!(list[0].numbers, vec![6, 7]);
    }

    #[test]
    fn upgrades_a_version_1_database_keeping_entries() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE participants (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
                                        phone TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
             CREATE TABLE picks (number INTEGER PRIMARY KEY CHECK (number BETWEEN 1 AND 60),
                                 participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE);
             CREATE INDEX picks_by_participant ON picks(participant_id);
             INSERT INTO participants (name, phone, created_at) VALUES ('Ana', '81999990001', 1);
             INSERT INTO picks (number, participant_id) VALUES (5, 1), (12, 1);",
        )
        .unwrap();

        let db = Db::init(conn).unwrap();
        let list = db.list_entries().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].numbers, vec![5, 12]);
        assert_eq!(list[0].cotas, 0);

        // 12 was exclusive in version 1; now someone else can pick it too.
        created(db.create_entry("Bia", "81999990002", 1, &[12], 2).unwrap());
        assert_eq!(db.pick_counts().unwrap()[11], 2);

        let version: i64 = db
            .lock()
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn cotas_are_stored_and_listed() {
        let db = Db::open_in_memory().unwrap();
        let ana = created(db.create_entry("Ana", "81999990001", 3, &[5], 1).unwrap());
        assert_eq!(ana.cotas, 3);
        created(db.create_entry("Bia", "81999990002", 0, &[6], 2).unwrap());
        created(
            db.create_entry("Caio", "81999990003", 100, &[7], 3)
                .unwrap(),
        );
        let cotas: Vec<u8> = db.list_entries().unwrap().iter().map(|e| e.cotas).collect();
        assert_eq!(cotas, vec![3, 0, 100]);
        assert!(db
            .create_entry("Davi", "81999990004", 101, &[8], 4)
            .is_err());
    }

    #[test]
    fn upgrades_a_version_2_database_adding_cotas() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE participants (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
                                        phone TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
             CREATE TABLE picks (participant_id INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
                                 number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 60),
                                 PRIMARY KEY (participant_id, number));
             INSERT INTO participants (name, phone, created_at) VALUES ('Ana', '81999990001', 1);
             INSERT INTO picks (participant_id, number) VALUES (1, 5), (1, 12);
             PRAGMA user_version = 2;",
        )
        .unwrap();

        let db = Db::init(conn).unwrap();
        let list = db.list_entries().unwrap();
        assert_eq!((list.len(), list[0].cotas), (1, 0));
        assert_eq!(list[0].numbers, vec![5, 12]);
        created(db.create_entry("Bia", "81999990002", 4, &[12], 2).unwrap());
        assert_eq!(db.list_entries().unwrap()[1].cotas, 4);
    }

    #[test]
    fn draws_roundtrip() {
        let db = Db::open_in_memory().unwrap();
        let d = |contest, date: &str| Draw {
            contest,
            date: date.into(),
            numbers: [1, 2, 3, 4, 5, 6],
        };
        let batch = vec![d(1, "2006-01-01"), d(2, "2010-05-05"), d(3, "2026-11-29")];
        assert_eq!(db.insert_draws(&batch).unwrap(), 3);
        assert_eq!(db.insert_draws(&batch).unwrap(), 0);
        assert_eq!(db.max_contest().unwrap(), Some(3));
        let since = db.draws_since("2010-01-01").unwrap();
        assert_eq!(
            since.iter().map(|x| x.contest).collect::<Vec<_>>(),
            vec![2, 3]
        );
    }
}
