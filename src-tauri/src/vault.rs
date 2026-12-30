use base64::{engine::general_purpose::STANDARD, Engine};
use keyring::{Entry, Error};

// Access the OS vault only on the first credential operation. Browsing local
// works requires neither a login nor a keychain prompt.
pub fn key() -> Result<[u8; 32], String> {
    let denied = || "系统安全存储不可用，请解锁钥匙串或凭据管理器后重试。".to_owned();
    let service = if cfg!(target_os = "ios") {
        "org.kumaplayer.mobile"
    } else {
        "org.kumaplayer.next"
    };
    let item = Entry::new(service, "library-key-v1").map_err(|_| denied())?;
    read_or_create(item.get_password(), |text| item.set_password(text))
}

fn read_or_create(
    saved: Result<String, Error>,
    save: impl FnOnce(&str) -> Result<(), Error>,
) -> Result<[u8; 32], String> {
    let denied = || "系统安全存储不可用，请解锁钥匙串或凭据管理器后重试。".to_owned();
    match saved {
        Ok(text) => STANDARD
            .decode(text)
            .map_err(|_| denied())?
            .try_into()
            .map_err(|_| denied()),
        Err(Error::NoEntry) => {
            let key: [u8; 32] = rand::random();
            save(&STANDARD.encode(key)).map_err(|_| denied())?;
            Ok(key)
        }
        Err(_) => Err(denied()),
    }
}

#[test]
fn never_overwrite_an_inaccessible_or_malformed_key() {
    let never = |_: &str| -> Result<(), Error> { panic!("must not replace an existing key") };
    assert_eq!(
        read_or_create(Ok(STANDARD.encode([7u8; 32])), never).unwrap(),
        [7; 32]
    );
    assert!(read_or_create(Ok("broken".into()), never).is_err());
    assert!(read_or_create(Ok(STANDARD.encode([7u8; 30])), never).is_err());
    assert!(read_or_create(Err(Error::BadEncoding(vec![])), never).is_err());
    let mut text = String::new();
    let first = read_or_create(Err(Error::NoEntry), |s| {
        text = s.to_string();
        Ok(())
    })
    .unwrap();
    assert_eq!(read_or_create(Ok(text), never).unwrap(), first);
}
