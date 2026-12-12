use serde::Serialize;
use url::Url;

#[derive(Clone, Serialize, Debug, PartialEq)]
pub struct Link {
    pub uri: String,
    name: String,
}

// 표시용 쿼리만 디코딩하고 복사와 중복 판정에는 원문을 사용한다.
fn display_name(url: &Url, uri: &str) -> String {
    let mut hash = None;
    for (key, value) in url.query_pairs() {
        if key == "dn" && !value.trim().is_empty() {
            return value.into_owned();
        }
        if key == "xt" && hash.is_none() {
            hash = value
                .strip_prefix("urn:btih:")
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(8).collect::<String>().to_ascii_uppercase());
        }
    }
    hash.unwrap_or_else(|| match uri.char_indices().nth(50) {
        Some((end, _)) => format!("{}…", &uri[..end]),
        None => uri.to_owned(),
    })
}

#[derive(Default)]
pub struct Links(Vec<Link>);

impl Links {
    pub fn add(&mut self, uri: String) -> Result<(), &'static str> {
        let url = Url::parse(&uri)
            .ok()
            .filter(|u| u.scheme() == "magnet")
            .ok_or("올바른 마그넷 링크가 아닙니다.")?;
        if self.0.iter().any(|l| l.uri == uri) {
            return Err("이미 수집한 링크입니다.");
        }
        self.0.push(Link {
            name: display_name(&url, &uri),
            uri,
        });
        Ok(())
    }

    pub fn list(&self) -> Vec<Link> {
        self.0.clone()
    }

    pub fn remove(&mut self, uri: &str) {
        self.0.retain(|l| l.uri != uri);
    }

    pub fn text(&self, uri: Option<&str>) -> Result<String, &'static str> {
        let text = self
            .0
            .iter()
            .filter(|l| uri.is_none_or(|s| s == l.uri))
            .map(|l| l.uri.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if text.is_empty() {
            Err("복사할 링크가 없습니다.")
        } else {
            Ok(text)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_distinct_addresses_in_order() {
        let mut links = Links::default();
        let a = "magnet:?xt=urn:btih:ab&dn=%ED%95%9C%EA%B8%80";
        let b = "magnet:?xt=urn:btih:ab";
        assert!(links.add("https://example.org".into()).is_err());
        links.add(a.into()).unwrap();
        links.add(b.into()).unwrap();
        assert!(links.add(a.into()).is_err());
        assert_eq!(links.0[0].name, "한글");
        assert_eq!(links.0[1].name, "AB");
        assert_eq!(links.text(Some(b)).unwrap(), b);
        assert_eq!(links.text(None).unwrap(), format!("{a}\n{b}"));
        links.remove(a);
        assert!(links.text(Some(a)).is_err());
        links.add(a.into()).unwrap();
        assert_eq!(links.text(None).unwrap(), format!("{b}\n{a}"));
    }

    #[test]
    fn safe_fallbacks() {
        let mut links = Links::default();
        for uri in [
            "magnet:?dn=%ZZ%FF",
            "magnet:?xt=urn:btih:123456789",
            "magnet:?x",
        ] {
            links.add(uri.into()).unwrap();
        }
        links
            .add(format!("magnet:?x={}", "가".repeat(4096)))
            .unwrap();
        assert_eq!(links.0[0].name, "%ZZ�");
        assert_eq!(links.0[1].name, "12345678");
        assert_eq!(links.0[2].name, "magnet:?x");
        assert_eq!(links.0[3].name.chars().count(), 51);
    }
}
