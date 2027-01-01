use super::*;
use crate::routes::{self, Kind, Plan, Preference};

fn endpoint(base: &str) -> bool {
    !is_asmr(base) && normalize(base).as_deref() == Ok(base)
}

pub(super) fn username(db: &Connection, base: &str) -> Result<Option<String>, String> {
    db.query_row(
        "SELECT username FROM kikoeru_accounts WHERE base=?1",
        [base],
        |r| r.get(0),
    )
    .optional()
    .map_err(db_error)
}

fn choices(db: &Connection, root: &Root) -> Result<Vec<String>, String> {
    let mut query = db
        .prepare_cached(
            "SELECT base FROM kikoeru_accounts WHERE username=?1
         UNION SELECT path FROM library_roots r WHERE ?1 IS NULL AND type='kikoeru'
         AND preserve_history=1 AND NOT EXISTS (SELECT 1 FROM kikoeru_accounts WHERE base=r.path)",
        )
        .map_err(db_error)?;
    let all = query
        .query_map([&root.username], |row| row.get::<_, String>(0))
        .map_err(db_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(db_error)?;
    Ok(all
        .into_iter()
        .filter(|url| *url != root.base && endpoint(url))
        .collect())
}

fn preference(core: &Core, db: &Connection, root: &Root) -> Result<Preference, String> {
    let saved: Option<String> = db
        .query_row(
            "SELECT preference FROM kikoeru_routes WHERE root_id=? AND base=? AND username IS ?",
            params![root.id, root.base, root.username],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_error)?;
    if let Some(json) = saved {
        let pref: Preference = serde_json::from_str(&json).map_err(|_| routes::CHANGED)?;
        return Ok(
            if endpoint(&pref.alternate)
                && pref.alternate != root.base
                && username(db, &pref.alternate)? == root.username
            {
                pref
            } else {
                Preference::default()
            },
        );
    }

    // A username by itself (or two anonymous libraries) is not evidence of
    // a common installation. Each address must have its own saved login.
    if root.username.is_none() {
        return Ok(Preference::default());
    }
    let candidates = choices(db, root)?;
    if candidates.is_empty() {
        return Ok(Preference::default());
    }
    let Some(owner) = Session::load(core, db, &root.base)? else {
        return Ok(Preference::default());
    };
    Ok(routes::inferred(
        &root.base,
        candidates.into_iter().filter(|base| {
            Session::load(core, db, base)
                .ok()
                .flatten()
                .is_some_and(|other| {
                    other.username == owner.username
                        && ((!owner.password.is_empty() && owner.password == other.password)
                            || (!owner.token.is_empty() && owner.token == other.token))
                })
        }),
    ))
}

fn plan_in(core: &Core, db: &Connection, root: &Root) -> Result<Arc<Plan>, String> {
    root.check(db)?;
    let pref = preference(core, db, root)?;
    Ok(core.route(Kind::Kikoeru, root.scope(), &root.base, pref))
}

pub(in crate::kikoeru) async fn plan(core: &Arc<Core>, root: &Root) -> Result<Arc<Plan>, String> {
    let root = root.clone();
    core.blocking(move |core| plan_in(core, &*database(core)?, &root))
        .await
}

fn by_base(db: &Connection, base: &str) -> Result<Option<Root>, String> {
    db.prepare_cached(&format!("{} AND r.path=?1", Root::ACTIVE))
        .map_err(db_error)?
        .query_row([base], Root::read)
        .optional()
        .map_err(db_error)
}

pub(crate) async fn route_for(core: &Arc<Core>, base: &str) -> Result<Option<Arc<Plan>>, String> {
    Ok(active_plan(core, base).await?.map(|(_, plan)| plan))
}

pub(super) async fn active_plan(
    core: &Arc<Core>,
    base: &str,
) -> Result<Option<(Root, Arc<Plan>)>, String> {
    if is_asmr(base) {
        return Ok(None);
    }
    let base = base.to_owned();
    core.blocking(move |core| {
        let db = database(core)?;
        by_base(&db, &base)?
            .map(|root| plan_in(core, &db, &root).map(|plan| (root, plan)))
            .transpose()
    })
    .await
}

pub(crate) async fn media_plan(
    core: &Arc<Core>,
    url: &str,
    scope: &str,
) -> Result<Option<Arc<Plan>>, String> {
    if let Some(plan) = core.kikoeru_route(scope) {
        return Ok(api_resource(plan.primary(), url).then_some(plan));
    }
    let (url, scope) = (url.to_owned(), scope.to_owned());
    core.blocking(move |core| {
        let db = database(core)?;
        let (root, expected) = resource_owner_in(&db, &url, None)?;
        if expected != scope {
            return Err(routes::CHANGED.into());
        }
        if is_asmr(&root.base) || !api_resource(&root.base, &url) {
            return Ok(None);
        }
        plan_in(core, &db, &root).map(Some)
    })
    .await
}

pub(crate) async fn routes(
    core: &Arc<Core>,
    input: Value,
    change: Option<Preference>,
    check: bool,
) -> Result<Value, String> {
    let base = input["primary"]
        .as_str()
        .filter(|s| endpoint(s))
        .ok_or(routes::CHANGED)?
        .to_owned();
    let root = core
        .blocking(move |core| {
            by_base(&*database(core)?, &base)?.ok_or_else(|| routes::CHANGED.to_owned())
        })
        .await?;
    if let Some(mut pref) = change {
        let mut prepared = None;
        let mut alternate_revision = 0;
        if !pref.alternate.trim().is_empty() {
            pref.alternate = normalize(&pref.alternate)?;
            if pref.alternate == root.base || is_asmr(&pref.alternate) {
                return Err("请填写同一自建 Kikoeru 的另一个地址。".into());
            }
            let check = root.clone();
            let candidate = pref.alternate.clone();
            let (known, revision) = core
                .blocking(move |core| {
                    let db = database(core)?;
                    check.check(&db)?;
                    if username(&db, &candidate)?.is_some_and(|name| Some(name) != check.username) {
                        return Err("备用地址已保存其他账号，请先检查连接。".into());
                    }
                    let known = choices(&db, &check)?.contains(&candidate)
                        || preference(core, &db, &check)?.alternate == candidate;
                    Ok((known, connections::revision(&db, &candidate)?))
                })
                .await?;
            alternate_revision = revision;
            if !known {
                if root.username.as_deref() != clean(&input["username"]) {
                    return Err("请使用和当前资料库相同的 Kikoeru 账号。".into());
                }
                probe(core, &pref.alternate).await?;
                prepared = prepare(core, &input, &pref.alternate, None).await?;
            }
        } else {
            pref.alternate.clear();
        }
        let current = root.clone();
        core.blocking(move |core| {
            let db = database(core)?;
            let tx = db.unchecked_transaction().map_err(db_error)?;
            current.check(&tx)?;
            if !pref.alternate.is_empty() && connections::revision(&tx, &pref.alternate)? != alternate_revision {
                return Err(routes::CHANGED.into());
            }
            if let Some(account) = prepared {
                if username(&tx, &pref.alternate)?.is_some() { return Err(routes::CHANGED.into()); }
                account.save(core, &tx, &pref.alternate)?;
            }
            if !pref.alternate.is_empty() && username(&tx, &pref.alternate)? != current.username {
                return Err(routes::CHANGED.into());
            }
            let encoded = serde_json::to_string(&pref).map_err(|_| routes::CHANGED)?;
            tx.execute("INSERT OR REPLACE INTO kikoeru_routes(root_id,base,username,preference) VALUES(?,?,?,?)",
                params![current.id,current.base,current.username,encoded]).map_err(db_error)?;
            tx.commit().map_err(db_error)
        }).await?;
    }
    if check {
        let page = request(core, &root, "/api/works?page=1&pageSize=1", None).await?;
        catalog::verify_page(&root.base, &page)?;
    }
    core.blocking(move |core| {
        let db = database(core)?;
        let plan = plan_in(core, &db, &root)?;
        let mut status = plan.status(choices(&db, &root)?);
        status["username"] = json!(root.username);
        Ok(status)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn saved_kikoeru_login_pair_excludes_guests_other_accounts_and_asmr() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::open(dir.path().into()).unwrap();
        let primary = "https://library.example/k";
        let lan = "http://192.168.1.10:8888";
        let spec = json!({"service":"kikoeru","primary":primary});
        let get = || core.dispatch("routes:get", spec.clone());
        let login = |base: &str, user: &str, password: &str| {
            Session {
                username: user.into(),
                token: format!("separate-{base}"),
                password: password.into(),
            }
            .save(&core, &database(&core).unwrap(), base)
            .unwrap()
        };
        {
            let db = database(&core).unwrap();
            library::upsert_remote(&db, lan, "LAN", false).unwrap();
            library::upsert_remote(&db, primary, "FRP", false).unwrap();
        }
        assert_eq!(get().await.unwrap()["alternate"], "");
        login(primary, "reader", "a");
        login(lan, "reader", "b");
        assert_eq!(get().await.unwrap()["alternate"], "");
        login(lan, "other", "a");
        assert_eq!(get().await.unwrap()["choices"], json!([]));
        login(lan, "reader", "a");
        login(MIRRORS[0], "reader", "a");
        let auto = get().await.unwrap();
        assert_eq!(auto["choices"], json!([lan]));
        assert_eq!(auto["alternate"], lan);
        assert_eq!(auto["mode"], "auto");
        core.dispatch(
            "routes:save",
            json!({"service":"kikoeru","primary":primary,
            "mode":"auto","alternate":""}),
        )
        .await
        .unwrap();
        assert_eq!(get().await.unwrap()["alternate"], "");
    }
}
