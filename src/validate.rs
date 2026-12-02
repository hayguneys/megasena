//! Input rules for an entry: name, Brazilian mobile number, share count and up to six
//! distinct numbers from 01 to 60. Messages are user-facing (pt-BR).

pub const MAX_NUMBER: u8 = 60;
pub const MAX_PICKS: usize = 6;
/// Shares ("cotas") a person may take, from 0 up to this.
pub const MAX_COTAS: u8 = 100;
/// Price of one share, in centavos (R$ 50,00).
pub const COTA_CENTS: u32 = 5_000;
const MAX_NAME_CHARS: usize = 60;

/// Area codes (DDD) currently in use in Brazil.
const DDDS: &[u8] = &[
    11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 24, 27, 28, 31, 32, 33, 34, 35, 37, 38, 41, 42, 43,
    44, 45, 46, 47, 48, 49, 51, 53, 54, 55, 61, 62, 63, 64, 65, 66, 67, 68, 69, 71, 73, 74, 75, 77,
    79, 81, 82, 83, 84, 85, 86, 87, 88, 89, 91, 92, 93, 94, 95, 96, 97, 98, 99,
];

#[derive(Debug, PartialEq, Eq)]
pub struct FieldError {
    pub field: &'static str,
    pub message: String,
}

fn err(field: &'static str, message: impl Into<String>) -> FieldError {
    FieldError {
        field,
        message: message.into(),
    }
}

/// Trims and collapses whitespace. Must start with a letter, so a name can
/// never turn into a spreadsheet formula in the CSV export.
pub fn normalize_name(raw: &str) -> Result<String, FieldError> {
    let name = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.chars().filter(|c| c.is_alphabetic()).count() < 2 {
        return Err(err("name", "Informe seu nome (pelo menos 2 letras)."));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(err(
            "name",
            format!("O nome pode ter no máximo {MAX_NAME_CHARS} caracteres."),
        ));
    }
    if !name.chars().next().is_some_and(char::is_alphabetic) {
        return Err(err("name", "O nome precisa começar com uma letra."));
    }
    let allowed = |c: char| {
        c.is_alphabetic()
            || matches!(c, ' ' | '\'' | '’' | '-' | '.')
            || ('\u{0300}'..='\u{036F}').contains(&c) // combining accents
    };
    if !name.chars().all(allowed) {
        return Err(err(
            "name",
            "Use apenas letras, espaços, hífen, ponto ou apóstrofo no nome.",
        ));
    }
    Ok(name)
}

/// Accepts any formatting ("(81) 9 9999-8888", "+55 81 99999-8888", "081…")
/// and returns 11 digits: DDD + 9 + 8 digits.
pub fn normalize_phone(raw: &str) -> Result<String, FieldError> {
    let mut digits: String = raw.chars().filter(char::is_ascii_digit).collect();
    if digits.len() == 13 && digits.starts_with("55") {
        digits.drain(..2);
    }
    if digits.len() == 12 && digits.starts_with('0') {
        digits.remove(0);
    }
    let invalid = || {
        err(
            "phone",
            "Informe um celular válido com DDD, por exemplo (81) 9 9999-9999.",
        )
    };
    if digits.len() != 11 {
        return Err(invalid());
    }
    let ddd: u8 = digits[..2].parse().map_err(|_| invalid())?;
    if !DDDS.contains(&ddd) {
        return Err(err(
            "phone",
            format!("O DDD {ddd} não existe. Confira o número."),
        ));
    }
    if digits.as_bytes()[2] != b'9' {
        return Err(err(
            "phone",
            "Celulares começam com 9 depois do DDD, por exemplo (81) 9 9999-9999.",
        ));
    }
    Ok(digits)
}

/// "81999998888" → "(81) 99999-8888".
pub fn format_phone(digits: &str) -> String {
    if digits.len() == 11 && digits.bytes().all(|b| b.is_ascii_digit()) {
        format!("({}) {}-{}", &digits[..2], &digits[2..7], &digits[7..])
    } else {
        digits.to_owned()
    }
}

/// The share count picked in the dropdown: required, 0 to `MAX_COTAS`.
pub fn normalize_cotas(raw: Option<i64>) -> Result<u8, FieldError> {
    let Some(n) = raw else {
        return Err(err("cotas", "Escolha quantas cotas você vai querer."));
    };
    u8::try_from(n)
        .ok()
        .filter(|&c| c <= MAX_COTAS)
        .ok_or_else(|| err("cotas", format!("As cotas vão de 0 a {MAX_COTAS}.")))
}

/// Amount due for `cotas` shares: 3 → "R$ 150,00", 100 → "R$ 5.000,00".
pub fn format_brl_cotas(cotas: u8) -> String {
    let cents = u32::from(cotas) * COTA_CENTS;
    let reais = (cents / 100).to_string();
    let mut grouped = String::new();
    for (i, ch) in reais.chars().enumerate() {
        if i > 0 && (reais.len() - i).is_multiple_of(3) {
            grouped.push('.');
        }
        grouped.push(ch);
    }
    format!("R$ {grouped},{:02}", cents % 100)
}

/// 1 to 6 distinct numbers in 1..=60, returned sorted.
pub fn normalize_numbers(raw: &[i64]) -> Result<Vec<u8>, FieldError> {
    if raw.is_empty() {
        return Err(err("numbers", "Escolha pelo menos uma dezena."));
    }
    if raw.len() > MAX_PICKS {
        return Err(err(
            "numbers",
            format!("Cada pessoa pode escolher no máximo {MAX_PICKS} dezenas."),
        ));
    }
    let mut out = Vec::with_capacity(raw.len());
    for &n in raw {
        if !(1..=i64::from(MAX_NUMBER)).contains(&n) {
            return Err(err("numbers", "As dezenas vão de 01 a 60."));
        }
        let n = n as u8;
        if out.contains(&n) {
            return Err(err(
                "numbers",
                format!("A dezena {n:02} aparece duas vezes."),
            ));
        }
        out.push(n);
    }
    out.sort_unstable();
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(
            normalize_name("  maria   da  silva ").unwrap(),
            "maria da silva"
        );
        assert_eq!(
            normalize_name("João D'Ávila-Souza Jr.").unwrap(),
            "João D'Ávila-Souza Jr."
        );
        assert_eq!(normalize_name("Jose\u{301}").unwrap(), "Jose\u{301}");
        assert_eq!(normalize_name("A").unwrap_err().field, "name");
        assert!(normalize_name("=HYPERLINK(1)").is_err());
        assert!(normalize_name("-Ana").is_err());
        assert!(normalize_name("Ana <b>").is_err());
        assert!(normalize_name("R2D2 robô").is_err());
        assert!(normalize_name(&"a".repeat(61)).is_err());
        assert!(normalize_name(&"a".repeat(60)).is_ok());
    }

    #[test]
    fn phones() {
        assert_eq!(normalize_phone("(81) 9 9999-8888").unwrap(), "81999998888");
        assert_eq!(normalize_phone("+55 81 99999-8888").unwrap(), "81999998888");
        assert_eq!(normalize_phone("081999998888").unwrap(), "81999998888");
        assert_eq!(normalize_phone("11 98765 4321").unwrap(), "11987654321");
        // landline, missing digits, unknown DDD
        assert!(normalize_phone("(81) 3355-1234").is_err());
        assert!(normalize_phone("8199999888").is_err());
        assert!(normalize_phone("(20) 99999-8888")
            .unwrap_err()
            .message
            .contains("DDD 20"));
        assert!(normalize_phone("(81) 89999-8888").is_err());
        assert!(normalize_phone("").is_err());
    }

    #[test]
    fn phone_format() {
        assert_eq!(format_phone("81999998888"), "(81) 99999-8888");
        assert_eq!(format_phone("123"), "123");
    }

    #[test]
    fn cotas() {
        assert_eq!(normalize_cotas(Some(0)).unwrap(), 0);
        assert_eq!(normalize_cotas(Some(3)).unwrap(), 3);
        assert_eq!(normalize_cotas(Some(100)).unwrap(), 100);
        assert_eq!(normalize_cotas(None).unwrap_err().field, "cotas");
        assert!(normalize_cotas(Some(101)).is_err());
        assert!(normalize_cotas(Some(-1)).is_err());
        assert!(normalize_cotas(Some(300)).is_err());
        assert_eq!(format_brl_cotas(0), "R$ 0,00");
        assert_eq!(format_brl_cotas(1), "R$ 50,00");
        assert_eq!(format_brl_cotas(3), "R$ 150,00");
        assert_eq!(format_brl_cotas(20), "R$ 1.000,00");
        assert_eq!(format_brl_cotas(100), "R$ 5.000,00");
    }

    #[test]
    fn numbers() {
        assert_eq!(normalize_numbers(&[33, 5, 12]).unwrap(), vec![5, 12, 33]);
        assert_eq!(normalize_numbers(&[1, 60]).unwrap(), vec![1, 60]);
        assert!(normalize_numbers(&[]).is_err());
        assert!(normalize_numbers(&[0]).is_err());
        assert!(normalize_numbers(&[61]).is_err());
        assert!(normalize_numbers(&[-5]).is_err());
        assert!(normalize_numbers(&[1, 2, 3, 4, 5, 6, 7]).is_err());
        assert!(normalize_numbers(&[7, 7])
            .unwrap_err()
            .message
            .contains("07"));
    }
}
