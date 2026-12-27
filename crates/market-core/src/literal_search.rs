//! Literal display filtering shared by native and CLI snapshots.
//!
//! Mirrors the web's word-boundary phrase match, then reordered keyword AND.
//! This is spelling-based matching, without topic expansion, stemming or fuzzy
//! guesses. NFKC normalization, lowercase and alphanumeric boundaries match web.

use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

pub(crate) fn normalize(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut separator = false;
    if text.is_ascii() {
        for byte in text.bytes() {
            if byte.is_ascii_alphanumeric() {
                if separator && !result.is_empty() {
                    result.push(' ');
                }
                result.push(byte.to_ascii_lowercase() as char);
                separator = false;
            } else {
                separator = true;
            }
        }
        return result;
    }
    for character in text.nfkc().flat_map(char::to_lowercase) {
        if character.is_alphanumeric() {
            if separator && !result.is_empty() {
                result.push(' ');
            }
            result.push(character);
            separator = false;
        } else {
            separator = true;
        }
    }
    result
}

fn contains_word_bounded(haystack: &str, phrase: &str) -> bool {
    if phrase.is_empty() {
        return true;
    }
    let hb = haystack.as_bytes();
    let plen = phrase.len();
    let mut offset = 0;
    while let Some(pos) = haystack[offset..].find(phrase) {
        let start = offset + pos;
        let end = start + plen;
        if (start == 0 || hb[start - 1] == b' ') && (end == hb.len() || hb[end] == b' ') {
            return true;
        }
        offset = start + 1;
        while offset < hb.len() && !haystack.is_char_boundary(offset) {
            offset += 1;
        }
    }
    false
}

pub fn matches_single_term_search(text: &str, query: &str) -> bool {
    let term = query.nfkc().collect::<String>();
    let term = term.trim();
    term.chars().any(char::is_alphanumeric)
        && term
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
        && contains_word_bounded(&normalize(text), &normalize(term))
}

fn is_stop_word(word: &str) -> bool {
    matches!(
        word,
        "a" | "an"
            | "the"
            | "and"
            | "or"
            | "for"
            | "with"
            | "to"
            | "in"
            | "on"
            | "at"
            | "of"
            | "from"
            | "by"
            | "my"
            | "i"
            | "want"
            | "looking"
            | "find"
            | "show"
            | "please"
    )
}

pub fn matches_literal_search(text: &str, query: &str) -> bool {
    let phrase = normalize(query);
    phrase.is_empty() || matches_normalized(&normalize(text), &phrase)
}

/// Both inputs have already been normalized with the same Unicode and word boundaries.
pub(crate) fn matches_normalized(haystack: &str, phrase: &str) -> bool {
    if phrase.is_empty() {
        return true;
    }
    if !phrase.contains(' ') {
        return haystack.split(' ').any(|word| word == phrase);
    }
    if contains_word_bounded(haystack, phrase) {
        return true;
    }
    let available: HashSet<_> = haystack.split_whitespace().collect();
    let mut words = phrase.split_whitespace().filter(|word| !is_stop_word(word));
    let Some(first) = words.next() else {
        return false;
    };
    available.contains(first) && words.all(|word| available.contains(word))
}

#[cfg(test)]
mod tests {
    use super::matches_literal_search as matches;

    #[test]
    fn reordered_words_can_span_listing_fields() {
        let fields = [
            "Bicycle",
            "Bright red frame",
            "transport",
            "vintage",
            "Helsinki",
        ];
        assert!(matches(&fields.join(" "), "red bicycle vintage Helsinki"));
        assert!(!matches(&fields.join(" "), "red bicycle vintage Tampere"));
    }

    #[test]
    fn words_do_not_match_inside_other_words() {
        assert!(!matches("steak", "tea"));
        assert!(!matches("carpet", "car"));
        assert!(!matches("breadboard", "bread board"));
        assert!(!matches("AB12", "12"));
        assert!(matches("Green tea and a car", "tea car"));
    }

    #[test]
    fn punctuation_and_hyphens_are_word_boundaries() {
        assert!(matches("T-Shirt", "t shirt"));
        assert!(matches("T_Shirt", "T-SHIRT"));
        assert!(matches("Red, city bicycle!", "bicycle / red"));
        assert!(matches("women's winter boots", "winter women's boots"));
    }

    #[test]
    fn unicode_lowercase_preserves_finnish_letters() {
        assert!(matches("Fresh meat", "MEAT"));
        assert!(matches("Fresh MEAT", "meat"));
        assert!(matches("Helsinki: TUORE LEIPÄ", "leipä tuore"));
        assert!(matches("KÄYTETTY PYÖRÄ", "pyörä käytetty"));
        assert!(!matches("LEIPÄ", "leipa"));
    }

    #[test]
    fn grammatical_stop_words_match_web_without_becoming_semantic_expansion() {
        assert!(matches("Bright red bicycle", "I want a red bicycle please"));
        assert!(!matches("Bright red bicycle", "the and"));
        assert!(matches("The and or labels", "the and"));
        assert!(!matches("Beef steaks", "human edible products"));
        assert!(!matches("Fresh bread", "food"));
        assert!(!matches("Used phone", "electronics"));
        assert!(!matches("Bicycle", "bicyle"));
    }

    #[test]
    fn empty_or_punctuation_only_queries_do_not_filter() {
        for query in ["", " \n\t ", "---"] {
            assert!(matches("Anything", query));
        }
        assert!(!matches("", "bicycle"));
    }

    #[test]
    fn unicode_normalization_matches_web() {
        assert!(matches("FRESH bread", "ＦＲＥＳＨ bread"));
        assert!(matches("Café", "Cafe\u{301}"));
    }
}
