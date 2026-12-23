//! Opening the app window safely (SEC-L1…L4 of the 2026-12-24 hardening).
//!
//! - **Launch codes:** the browser is opened at `/?launch=<code>`. A code is random (256 bits,
//!   from the OS), works once and only for 60 s, and is traded for the session cookie. The
//!   long-lived instance secret never goes into a URL or a command line.
//! - **Instance check:** a second start of the app reads `instance.json` (owner-only) and proves
//!   to the running copy that it knows the instance secret, and the running copy proves the same
//!   back (HMAC-SHA256 over a server challenge and a client challenge). Only then does the
//!   running copy hand out a fresh launch code. A program squatting on the port cannot answer.
//! - **Cookie:** the session cookie holds its own random value (not the API token), named with
//!   the port; the API token is given out only by `/api/session`.
//! - **Dev mode:** `MTL_DEV=1` is honoured only in debug builds.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a launch code (and a server challenge) stays valid.
pub const CODE_TTL: Duration = Duration::from_secs(60);
/// At most this many codes wait at once; the oldest is dropped first.
const MAX_WAITING: usize = 16;

/// Domain labels, so a proof made for one direction can never be replayed as the other.
const CLIENT_LABEL: &str = "mtl-open-request-v1";
const SERVER_LABEL: &str = "mtl-instance-proof-v1";

/// `n` random bytes from the operating system, as lowercase hex.
pub fn random_hex(n: usize) -> String {
    use rand::RngCore;
    let mut bytes = vec![0u8; n];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex(&bytes)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Equal-length compare in constant time (only the length can leak).
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// HMAC-SHA256 (RFC 2104) over the `sha2` crate the app already uses.
pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK];
    let mut opad = [0x5cu8; BLOCK];
    for i in 0..BLOCK {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner);
    let mut out = [0u8; 32];
    out.copy_from_slice(&outer.finalize());
    out
}

fn proof(secret: &str, label: &str, server_challenge: &str, client_challenge: &str) -> String {
    let msg = format!("{label}\n{server_challenge}\n{client_challenge}");
    hex(&hmac_sha256(secret.as_bytes(), msg.as_bytes()))
}

/// What the second start sends to show it knows the instance secret.
pub fn client_proof(secret: &str, server_challenge: &str, client_challenge: &str) -> String {
    proof(secret, CLIENT_LABEL, server_challenge, client_challenge)
}

/// What the running copy sends back to show it knows the instance secret too.
pub fn server_proof(secret: &str, server_challenge: &str, client_challenge: &str) -> String {
    proof(secret, SERVER_LABEL, server_challenge, client_challenge)
}

/// Random values that work once and only for [`CODE_TTL`] (launch codes, server challenges).
pub struct OneTimeCodes {
    waiting: Mutex<Vec<(String, Instant)>>,
}

impl Default for OneTimeCodes {
    fn default() -> Self {
        Self::new()
    }
}

impl OneTimeCodes {
    pub fn new() -> Self {
        OneTimeCodes { waiting: Mutex::new(Vec::new()) }
    }

    pub fn mint(&self) -> String {
        self.mint_at(Instant::now())
    }

    fn mint_at(&self, now: Instant) -> String {
        let code = random_hex(32);
        let mut g = self.waiting.lock().unwrap_or_else(|p| p.into_inner());
        g.retain(|(_, made)| now.saturating_duration_since(*made) <= CODE_TTL);
        while g.len() >= MAX_WAITING {
            g.remove(0);
        }
        g.push((code.clone(), now));
        code
    }

    /// True once for a code that was minted here less than [`CODE_TTL`] ago; the code is gone after.
    pub fn take(&self, code: &str) -> bool {
        self.take_at(code, Instant::now())
    }

    fn take_at(&self, code: &str, now: Instant) -> bool {
        let mut g = self.waiting.lock().unwrap_or_else(|p| p.into_inner());
        g.retain(|(_, made)| now.saturating_duration_since(*made) <= CODE_TTL);
        // Look at every entry (no early exit), so timing does not tell how far a guess got.
        let mut found = None;
        for (i, (c, _)) in g.iter().enumerate() {
            if ct_eq(c.as_bytes(), code.as_bytes()) {
                found = Some(i);
            }
        }
        match found {
            Some(i) => {
                g.remove(i);
                true
            }
            None => false,
        }
    }
}

/// `instance.json` in the data folder (written owner-only: 0600 on Unix, icacls on Windows).
/// Files from v1.0.6 and older have `launch_secret` instead; they read as an empty secret.
#[derive(Serialize, Deserialize, Default)]
pub struct InstanceInfo {
    pub port: u16,
    #[serde(default)]
    pub instance_secret: String,
}

/// `MTL_DEV=1` turns off the cookie check for the Vite dev server. Release builds ignore it.
pub fn dev_mode_from_env(value: Option<&str>, debug_build: bool) -> bool {
    debug_build && value.map(|v| v.trim() == "1").unwrap_or(false)
}

/// The session cookie's name. With the port in it, two copies on different ports (or another
/// local site) never overwrite or read each other's cookie by name.
pub fn cookie_name(port: u16) -> String {
    format!("mtl_session_{port}")
}

#[derive(Serialize, Deserialize)]
pub struct OpenRequest {
    pub challenge: String,
    pub client_challenge: String,
    pub proof: String,
}

#[derive(Serialize, Deserialize)]
pub struct OpenAnswer {
    pub proof: String,
    pub code: String,
}

/// Why a second start did not use the copy recorded in `instance.json`.
#[derive(Debug, PartialEq)]
pub enum CheckFailed {
    /// Nothing listens on the port (the usual case after a crash or a restart).
    NotRunning,
    /// Something answers but did not prove it is this app (an older version, or another program).
    NotProven(String),
}

/// Second start: asks the copy on `port` for a fresh launch code, after both sides proved they
/// know `secret`. Returns the code.
pub async fn ask_running_instance(port: u16, secret: &str) -> Result<String, CheckFailed> {
    if secret.is_empty() {
        return Err(CheckFailed::NotProven("no instance secret in the run-info file".into()));
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|e| CheckFailed::NotProven(format!("http client: {e}")))?;
    let base = format!("http://127.0.0.1:{port}");
    let resp = match client.get(format!("{base}/api/instance/challenge")).send().await {
        Ok(r) => r,
        Err(e) if e.is_connect() => return Err(CheckFailed::NotRunning),
        Err(e) => return Err(CheckFailed::NotProven(format!("challenge request: {e}"))),
    };
    if !resp.status().is_success() {
        return Err(CheckFailed::NotProven(format!("challenge answer {}", resp.status().as_u16())));
    }
    let challenge = resp
        .json::<serde_json::Value>()
        .await
        .ok()
        .and_then(|v| v.get("challenge").and_then(|c| c.as_str()).map(str::to_string))
        .filter(|c| c.len() == 64 && c.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| CheckFailed::NotProven("no challenge in the answer".into()))?;
    let client_challenge = random_hex(32);
    let req = OpenRequest {
        proof: client_proof(secret, &challenge, &client_challenge),
        challenge: challenge.clone(),
        client_challenge: client_challenge.clone(),
    };
    let resp = client
        .post(format!("{base}/api/instance/open"))
        .json(&req)
        .send()
        .await
        .map_err(|e| CheckFailed::NotProven(format!("open request: {e}")))?;
    if !resp.status().is_success() {
        return Err(CheckFailed::NotProven(format!("open answer {}", resp.status().as_u16())));
    }
    let answer: OpenAnswer = resp
        .json()
        .await
        .map_err(|e| CheckFailed::NotProven(format!("open answer: {e}")))?;
    let expected = server_proof(secret, &challenge, &client_challenge);
    if !ct_eq(answer.proof.as_bytes(), expected.as_bytes()) {
        return Err(CheckFailed::NotProven("wrong proof".into()));
    }
    if answer.code.len() != 64 || !answer.code.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CheckFailed::NotProven("bad launch code".into()));
    }
    Ok(answer.code)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
    }

    /// RFC 4231 test cases 1, 2, 3, 4, 6 and 7 (HMAC-SHA-256).
    #[test]
    fn hmac_sha256_matches_rfc_4231() {
        let cases: Vec<(Vec<u8>, Vec<u8>, &str)> = vec![
            (vec![0x0b; 20], b"Hi There".to_vec(), "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"),
            (b"Jefe".to_vec(), b"what do ya want for nothing?".to_vec(), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"),
            (vec![0xaa; 20], vec![0xdd; 50], "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"),
            (
                unhex("0102030405060708090a0b0c0d0e0f10111213141516171819"),
                vec![0xcd; 50],
                "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b",
            ),
            (
                vec![0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First".to_vec(),
                "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54",
            ),
            (
                vec![0xaa; 131],
                b"This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.".to_vec(),
                "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2",
            ),
        ];
        for (key, data, want) in cases {
            assert_eq!(hex(&hmac_sha256(&key, &data)), want);
        }
    }

    #[test]
    fn proofs_differ_by_direction_secret_and_challenge() {
        let a = client_proof("secret-one", "s1", "c1");
        assert_eq!(a, client_proof("secret-one", "s1", "c1"));
        assert_ne!(a, server_proof("secret-one", "s1", "c1"));
        assert_ne!(a, client_proof("secret-two", "s1", "c1"));
        assert_ne!(a, client_proof("secret-one", "s2", "c1"));
        assert_ne!(a, client_proof("secret-one", "s1", "c2"));
    }

    #[test]
    fn random_values_are_long_and_different() {
        let a = random_hex(32);
        assert_eq!(a.len(), 64);
        assert!(a.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(a, random_hex(32));
    }

    #[test]
    fn launch_code_works_once() {
        let codes = OneTimeCodes::new();
        let c = codes.mint();
        assert_eq!(c.len(), 64, "256 bits");
        assert!(!codes.take("wrong"));
        assert!(!codes.take(""));
        assert!(codes.take(&c));
        assert!(!codes.take(&c), "second use is refused");
    }

    #[test]
    fn launch_code_expires_after_60_seconds() {
        let codes = OneTimeCodes::new();
        let t0 = Instant::now();
        let fresh = codes.mint_at(t0);
        let old = codes.mint_at(t0);
        assert!(codes.take_at(&fresh, t0 + Duration::from_secs(59)));
        assert!(!codes.take_at(&old, t0 + Duration::from_secs(61)), "expired");
    }

    #[test]
    fn only_a_few_codes_wait_at_once() {
        let codes = OneTimeCodes::new();
        let first = codes.mint();
        let rest: Vec<String> = (0..MAX_WAITING).map(|_| codes.mint()).collect();
        assert!(!codes.take(&first), "the oldest was dropped");
        assert!(rest.iter().all(|c| codes.take(c)));
    }

    #[test]
    fn dev_mode_only_in_debug_builds() {
        assert!(dev_mode_from_env(Some("1"), true));
        assert!(dev_mode_from_env(Some(" 1 "), true));
        assert!(!dev_mode_from_env(Some("0"), true));
        assert!(!dev_mode_from_env(None, true));
        // Release builds ignore the variable.
        assert!(!dev_mode_from_env(Some("1"), false));
        assert!(!dev_mode_from_env(None, false));
    }

    #[test]
    fn cookie_name_has_the_port() {
        assert_eq!(cookie_name(8000), "mtl_session_8000");
        assert_ne!(cookie_name(8000), cookie_name(8001));
    }

    #[test]
    fn old_instance_file_reads_with_an_empty_secret() {
        let old: InstanceInfo = serde_json::from_str(r#"{"port":8000,"launch_secret":"abc"}"#).unwrap();
        assert_eq!(old.port, 8000);
        assert!(old.instance_secret.is_empty());
        let new: InstanceInfo =
            serde_json::from_str(r#"{"port":8001,"instance_secret":"xyz"}"#).unwrap();
        assert_eq!(new.instance_secret, "xyz");
    }
}
