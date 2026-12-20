use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    En,
    Zh,
    #[default]
    System,
}

// The preference is optional. A value from a newer version must not make
// the rest of config.json unreadable or reset the selected Docker engine.
pub fn read<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Language, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(serde_json::from_value(value).unwrap_or_default())
}

impl Language {
    pub fn is_system(&self) -> bool {
        *self == Self::System
    }

    #[cfg(any(windows, test))]
    fn from_lang_id(id: u16) -> Self {
        // The low ten bits of a Windows LANGID are the primary language.
        if id & 0x03ff == 0x04 {
            Self::Zh
        } else {
            Self::En
        }
    }

    pub fn resolved(self) -> Self {
        if !self.is_system() {
            return self;
        }
        #[cfg(windows)]
        {
            // SAFETY: this takes no pointers and reads the user's UI language.
            Self::from_lang_id(unsafe {
                windows_sys::Win32::Globalization::GetUserDefaultUILanguage()
            })
        }
        #[cfg(not(windows))]
        {
            Self::En
        }
    }

    pub fn text<'a>(self, en: &'a str, zh: &'a str) -> &'a str {
        if self.resolved() == Self::Zh {
            zh
        } else {
            en
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Language::*;

    #[test]
    fn matches_chinese_display_languages_and_falls_back_to_english() {
        for id in [0x0804, 0x0404, 0x0c04, 0x1004, 0x1404] {
            assert_eq!(super::Language::from_lang_id(id), Zh);
        }
        for id in [0x0409, 0x0411, 0, 0x0407] {
            assert_eq!(super::Language::from_lang_id(id), En);
        }
        assert_eq!(Zh.text("Start", "启动"), "启动");
        assert_eq!(En.text("Start", "启动"), "Start");
    }
}
