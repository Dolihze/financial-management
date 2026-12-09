//! 「记住账号」本机凭据存储。
//!
//! - 只存在本机：`%LOCALAPPDATA%\<identifier>\credentials.json`，**不上传服务器、不入数据库、不进 git**。
//! - 密码用 Windows DPAPI（`CryptProtectData`）加密后再 base64 存盘：只有「当前 Windows 用户」能解开，
//!   拷到别的电脑 / 别的 Windows 账户都还原不出明文。账号名（用户名）本身不加密。
//! - 非 Windows 平台没有 DPAPI：**只保存账号、不保存密码**，绝不退化成明文存储。
//! - 可保存多个账号，最近登录的在前；可单独删除某个账号。
//! - 所有错误只返回给前端提示，不影响登录本身。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

/// DPAPI 附加熵：避免被其它程序直接用 CryptUnprotectData 解开
#[cfg(windows)]
const ENTROPY: &[u8] = b"financial-management/login-credentials/v1";
/// 最多保存的账号数（超出时丢掉最久没用的）
const MAX_ACCOUNTS: usize = 20;
const FILE_NAME: &str = "credentials.json";

/// 读-改-写要串行，避免两个命令同时写坏文件
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, Clone)]
struct Record {
    username: String,
    /// DPAPI 密文（base64）；空串 = 没有保存密码
    #[serde(default)]
    password_enc: String,
}

#[derive(Serialize, Deserialize, Default)]
struct Store {
    /// 最近登录的在前
    #[serde(default)]
    accounts: Vec<Record>,
}

/// 返回给前端的账号（密码已解密；无法解密时为空串）
#[derive(Serialize)]
pub struct SavedAccount {
    username: String,
    password: String,
}

// ---------------------------------------------------------------------------
// DPAPI
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod dpapi {
    use super::ENTROPY;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 }
    }

    /// 取出系统分配的输出并释放
    unsafe fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData as _);
        v
    }

    pub fn protect(plain: &[u8]) -> Option<Vec<u8>> {
        unsafe {
            let src = blob(plain);
            let ent = blob(ENTROPY);
            let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
            // UI_FORBIDDEN：任何情况下都不弹系统对话框
            let ok = CryptProtectData(
                &src,
                std::ptr::null(),
                &ent,
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            );
            if ok == 0 { None } else { Some(take(out)) }
        }
    }

    pub fn unprotect(cipher: &[u8]) -> Option<Vec<u8>> {
        unsafe {
            let src = blob(cipher);
            let ent = blob(ENTROPY);
            let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
            let ok = CryptUnprotectData(
                &src,
                std::ptr::null_mut(),
                &ent,
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            );
            if ok == 0 { None } else { Some(take(out)) }
        }
    }
}

#[cfg(windows)]
fn encrypt(plain: &str) -> Option<String> {
    dpapi::protect(plain.as_bytes()).map(|c| b64_encode(&c))
}

#[cfg(windows)]
fn decrypt(enc: &str) -> String {
    if enc.is_empty() {
        return String::new();
    }
    b64_decode(enc)
        .and_then(|c| dpapi::unprotect(&c))
        .and_then(|p| String::from_utf8(p).ok())
        .unwrap_or_default()
}

/// 非 Windows：没有 DPAPI，不保存密码
#[cfg(not(windows))]
fn encrypt(_plain: &str) -> Option<String> {
    None
}

#[cfg(not(windows))]
fn decrypt(_enc: &str) -> String {
    String::new()
}

// ---------------------------------------------------------------------------
// 最小 base64（避免为此新增依赖）
// ---------------------------------------------------------------------------

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[cfg_attr(not(windows), allow(dead_code))]
fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

#[cfg_attr(not(windows), allow(dead_code))]
fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let bytes: Vec<u8> = s.bytes().filter(|b| *b != b'=').collect();
    for chunk in bytes.chunks(4) {
        if chunk.len() < 2 {
            return None;
        }
        let mut n = 0u32;
        for (i, b) in chunk.iter().enumerate() {
            let v = B64.iter().position(|c| c == b)? as u32;
            n |= v << (18 - 6 * i);
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    Some(out)
}

// ---------------------------------------------------------------------------
// 文件存取
// ---------------------------------------------------------------------------

fn store_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app.path().app_local_data_dir().map_err(|e| format!("无法确定本机数据目录: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建本机数据目录: {e}"))?;
    Ok(dir.join(FILE_NAME))
}

fn read_store(path: &PathBuf) -> Store {
    // 文件不存在 / 损坏都当作空：不能因为它影响登录
    std::fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn write_store(path: &PathBuf, store: &Store) -> Result<(), String> {
    let json = serde_json::to_string(store).map_err(|e| e.to_string())?;
    // 先写临时文件再改名，避免写一半崩溃留下坏文件
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| format!("保存失败: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("保存失败: {e}"))
}

// ---------------------------------------------------------------------------
// 对外命令
// ---------------------------------------------------------------------------

/// 读取全部已保存账号（最近登录的在前），密码已解密。
#[tauri::command]
pub fn credentials_list(app: tauri::AppHandle) -> Result<Vec<SavedAccount>, String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let store = read_store(&store_path(&app)?);
    Ok(store
        .accounts
        .into_iter()
        .map(|r| SavedAccount { password: decrypt(&r.password_enc), username: r.username })
        .collect())
}

/// 保存（或更新）一个账号并移到最前。返回 true = 连密码一起保存了；false = 只保存了账号（当前系统不支持加密密码）。
#[tauri::command]
pub fn credentials_save(app: tauri::AppHandle, username: String, password: String) -> Result<bool, String> {
    let username = username.trim().to_string();
    if username.is_empty() {
        return Err("账号不能为空".into());
    }
    let (enc, saved) = match if password.is_empty() { None } else { encrypt(&password) } {
        Some(e) => (e, true),
        None => (String::new(), false),
    };
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = store_path(&app)?;
    let mut store = read_store(&path);
    store.accounts.retain(|r| r.username != username);
    store.accounts.insert(0, Record { username, password_enc: enc });
    store.accounts.truncate(MAX_ACCOUNTS);
    write_store(&path, &store)?;
    Ok(saved)
}

/// 删除某个已保存账号，其它账号保留。
#[tauri::command]
pub fn credentials_remove(app: tauri::AppHandle, username: String) -> Result<(), String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = store_path(&app)?;
    let mut store = read_store(&path);
    store.accounts.retain(|r| r.username != username);
    write_store(&path, &store)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_roundtrip() {
        for data in [&b""[..], b"a", b"ab", b"abc", b"abcd", &[0u8, 255, 128, 7, 9]] {
            assert_eq!(b64_decode(&b64_encode(data)).unwrap(), data);
        }
        assert_eq!(b64_encode(b"Man"), "TWFu");
        assert_eq!(b64_encode(b"Ma"), "TWE=");
        assert!(b64_decode("!!!!").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip_and_not_plaintext() {
        let enc = encrypt("Admin12345密码").expect("加密");
        assert!(!enc.contains("Admin12345"));
        assert_eq!(decrypt(&enc), "Admin12345密码");
        // 损坏的密文解不开，返回空串而不是 panic
        assert_eq!(decrypt("AAAA"), "");
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_never_stores_password() {
        assert!(encrypt("x").is_none());
    }
}
