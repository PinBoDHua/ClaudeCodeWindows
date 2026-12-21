//! The WebView can load one embedded document and three fixed resources.
use crate::state::PayloadMap;
use std::borrow::Cow;
use wry::http::{Method, Request, Response};
use wry::{NewWindowResponse, WebViewBuilder};

const INDEX: &str = "ccs://localhost/";
// WebView2 exposes wry's custom protocol through its HTTPS mapping. The
// resource handler sees the original URI, navigation and IPC see the mapping.
#[cfg(target_os = "windows")]
const DOCUMENT: &str = "https://ccs.localhost/";
#[cfg(not(target_os = "windows"))]
const DOCUMENT: &str = INDEX;

macro_rules! bundle {
    ($($file:literal),+ $(,)?) => { concat!($(include_str!($file), "\n;\n",)+) };
}

const VENDOR: &str = bundle!(
    "../ui/vendor/marked.js",
    "../ui/vendor/purify.js",
    "../ui/vendor/highlight.js",
    "../ui/vendor/xterm.js",
    "../ui/vendor/addon-fit.js",
);
const APP: &str = bundle!(
    "../ui/js/util.js",
    "../ui/js/state.js",
    "../ui/js/claude.js",
    "../ui/js/subagents.js",
    "../ui/js/timeline.js",
    "../ui/js/chrome.js",
    "../ui/js/inspector.js",
    "../ui/js/overlays.js",
    "../ui/js/previews.js",
    "../ui/js/safety.js",
    "../ui/js/search.js",
    "../ui/js/vault.js",
    "../ui/js/terminal.js",
    "../ui/js/palette.js",
    "../ui/js/actions.js",
    "../ui/js/app.js",
);
const STYLE: &str = concat!(
    include_str!("../ui/style.css"),
    "\n",
    include_str!("../ui/vendor/xterm.css")
);

fn payload_id(uri: &str) -> Option<&str> {
    let id = uri.strip_prefix("ccs://localhost/__payload/")?;
    if !id.is_empty()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        Some(id)
    } else {
        None
    }
}

fn not_found() -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(404)
        .body(Cow::Borrowed(&[][..]))
        .unwrap()
}

fn resource(req: Request<Vec<u8>>, payloads: &PayloadMap) -> Response<Cow<'static, [u8]>> {
    let uri = req.uri().to_string();
    if req.method() == Method::GET {
        // One-shot large IPC responses fetched by the page as JSON instead of
        // being embedded in an evaluate_script call.
        if let Some(id) = payload_id(&uri) {
            let entry = {
                let mut map = payloads.lock().unwrap_or_else(|e| e.into_inner());
                map.remove(id)
            };
            let Some((json, _)) = entry else {
                return not_found();
            };
            return Response::builder()
                .status(200)
                .header("Content-Type", "application/json; charset=utf-8")
                .header("X-Content-Type-Options", "nosniff")
                .header("Cache-Control", "no-store")
                .body(Cow::Owned(json.into_bytes()))
                .unwrap();
        }
    }
    let (mime, content) = match (req.method(), uri.as_str()) {
        (&Method::GET, INDEX) => ("text/html", include_str!("../ui/index.html")),
        (&Method::GET, "ccs://localhost/style.css") => ("text/css", STYLE),
        (&Method::GET, "ccs://localhost/vendor.js") => ("text/javascript", VENDOR),
        (&Method::GET, "ccs://localhost/app.js") => ("text/javascript", APP),
        _ => return not_found(),
    };
    Response::builder()
        .header("Content-Type", format!("{mime}; charset=utf-8"))
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(Cow::Borrowed(content.as_bytes()))
        .unwrap()
}

pub fn trusted_document(url: &str) -> bool {
    url == DOCUMENT
}

pub fn builder(
    payloads: PayloadMap,
    on_message: impl Fn(String) + 'static,
) -> WebViewBuilder<'static> {
    let builder = WebViewBuilder::new();
    #[cfg(target_os = "windows")]
    let builder = {
        use wry::WebViewBuilderExtWindows;
        builder.with_https_scheme(true)
    };
    builder
        .with_custom_protocol("ccs".into(), move |_, req| resource(req, &payloads))
        .with_url(INDEX)
        .with_devtools(cfg!(debug_assertions))
        .with_navigation_handler(|url| trusted_document(&url))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_download_started_handler(|_, _| false)
        .with_ipc_handler(move |req| {
            if trusted_document(&req.uri().to_string()) {
                on_message(req.into_body());
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_document_can_navigate_or_post_messages() {
        assert!(trusted_document(DOCUMENT));
        for url in [
            "",
            "about:blank",
            "file:///index.html",
            "data:text/html,hello",
            "http://ccs.localhost/",
            "https://ccs.localhost:444/",
            "https://ccs.localhost.example/",
            "https://ccs.localhost@example.org/",
            "https://ccs.localhost/app.js",
            "https://ccs.localhost/?url=other",
            "https://example.org/",
            "https://ccs.localhost/#fragment",
        ] {
            assert!(!trusted_document(url), "{url}");
        }
    }

    #[test]
    fn only_embedded_get_resources_are_served_and_scripts_require_self() {
        let payloads: PayloadMap = Default::default();
        let get = |url: &str| resource(Request::get(url).body(Vec::new()).unwrap(), &payloads);
        let index = get(INDEX);
        assert_eq!(index.status(), 200);
        let html = std::str::from_utf8(index.body()).unwrap();
        assert!(html.contains("default-src 'none'; script-src 'self';"));
        assert!(html.contains("frame-src 'none'"));
        for file in ["app.js", "vendor.js", "style.css"] {
            assert!(html.contains(&format!("\"/{file}\"")));
            let url = format!("{INDEX}{file}");
            let asset = get(&url);
            assert!(!asset.body().is_empty());
            assert_eq!(asset.headers()["x-content-type-options"], "nosniff");
        }
        assert_eq!(get("ccs://other/app.js").status(), 404);
        assert_eq!(get("ccs://localhost/unknown").status(), 404);
        assert_eq!(
            resource(Request::post(INDEX).body(Vec::new()).unwrap(), &payloads).status(),
            404
        );
    }

    #[test]
    fn large_payloads_are_served_once_and_unknown_ids_are_404() {
        let payloads: PayloadMap = Default::default();
        let id = crate::state::stash_payload(&payloads, "{\"a\":1}".to_string());
        let url = format!("{INDEX}__payload/{id}");
        let first = resource(Request::get(&url).body(Vec::new()).unwrap(), &payloads);
        assert_eq!(first.status(), 200);
        assert_eq!(first.body().as_ref(), b"{\"a\":1}");
        let second = resource(Request::get(&url).body(Vec::new()).unwrap(), &payloads);
        assert_eq!(second.status(), 404);
        let bad = resource(
            Request::get(format!("{INDEX}__payload/..%2Fx"))
                .body(Vec::new())
                .unwrap(),
            &payloads,
        );
        assert_eq!(bad.status(), 404);
    }
}
