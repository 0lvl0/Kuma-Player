use super::*;

impl Profiles {
    // Both services issue a single per-installation token. A different token
    // denotes a different library even if both URLs happen to be on one NAS.
    fn choices(&self, p: &Profile) -> Vec<String> {
        self.entries
            .values()
            .filter(|other| other.url != p.url && other.token == p.token)
            .map(|other| other.url.clone())
            .collect()
    }

    fn plan(&self, core: &Core, service: Service, p: &Profile) -> Arc<Plan> {
        let kind = match service {
            Service::Comic => Kind::Comic,
            Service::Nas => Kind::Nas,
        };
        let pref = match self.routes.get(&p.url) {
            Some(pref)
                if self
                    .entries
                    .get(&pref.alternate)
                    .is_some_and(|other| other.url != p.url && other.token == p.token) =>
            {
                pref.clone()
            }
            Some(_) => Preference::default(),
            None => routes::inferred(&p.url, self.choices(p).into_iter()),
        };
        core.route(kind, p.scope(), &p.url, pref)
    }
}

impl Service {
    pub(super) async fn plan(self, core: &Arc<Core>, p: &Profile) -> Result<Arc<Plan>, String> {
        let profile = p.clone();
        core.blocking(move |core| {
            let profiles = self.read(core)?;
            if profiles.current() != Some(&profile) {
                return Err(routes::CHANGED.into());
            }
            Ok(profiles.plan(core, self, &profile))
        })
        .await
    }
}

pub(crate) async fn media_plan(
    core: &Arc<Core>,
    scope: &str,
    url: &str,
) -> Result<Arc<Plan>, String> {
    let (scope, url) = (scope.to_owned(), url.to_owned());
    core.blocking(move |core| {
        let profiles = Service::Comic.read(core)?;
        let p = profiles.current().ok_or(routes::CHANGED)?;
        validate_media(p, &scope, &url)?;
        Ok(profiles.plan(core, Service::Comic, p))
    })
    .await
}

pub(crate) async fn routes(
    core: &Arc<Core>,
    kind: Kind,
    input: Value,
    change: Option<Preference>,
    check: bool,
) -> Result<Value, String> {
    let service = match kind {
        Kind::Comic => Service::Comic,
        Kind::Nas => Service::Nas,
        _ => unreachable!(),
    };
    let load = move |core: &Core| {
        if service == Service::Comic {
            comic::enabled(core)?;
        }
        service.read(core)
    };
    let mut profiles = core.blocking(load).await?;
    if profiles.native.is_some() {
        return Err("原生下载沿用 Kikoeru 的连接线路，请在 Kikoeru 设置中修改。".into());
    }
    let p = profiles.current().ok_or(routes::CHANGED)?.clone();
    if input["primary"] != p.url {
        return Err(routes::CHANGED.into());
    }
    if let Some(mut pref) = change {
        let previous = profiles.clone();
        if !pref.alternate.trim().is_empty() {
            pref.alternate = service.normalize(&pref.alternate)?;
            if pref.alternate == p.url {
                return Err("请填写与当前连接不同的地址。".into());
            }
            if !profiles.entries.contains_key(&pref.alternate) {
                let token = input["token"].as_str().unwrap_or_default().trim();
                if token != p.token {
                    return Err("备用地址需使用同一服务的访问凭据。".into());
                }
                profiles.select(
                    service,
                    &json!({"serviceUrl":pref.alternate, "token":token}),
                )?;
                let next = profiles.current().ok_or(routes::CHANGED)?;
                match service {
                    Service::Comic => {
                        comic::verify(core, next, false).await?;
                    }
                    Service::Nas => {
                        nas::verify(core, next).await?;
                    }
                }
                profiles.active = Some(p.url.clone());
            }
            if !profiles.choices(&p).contains(&pref.alternate) {
                return Err("备用地址不属于当前服务。".into());
            }
        } else {
            pref.alternate.clear();
        }
        profiles.routes.insert(p.url.clone(), pref);
        let _setup = core.services.setup.lock().await;
        profiles = core
            .blocking(move |core| {
                let mut downloads = core
                    .services
                    .downloads
                    .lock()
                    .map_err(|_| routes::CHANGED)?;
                if load(core)? != previous {
                    return Err(routes::CHANGED.into());
                }
                profiles.save(service, core)?;
                if service == Service::Nas {
                    downloads.revision += 1;
                }
                Ok(profiles)
            })
            .await?;
    }
    if check {
        match service {
            Service::Comic => {
                comic::verify(core, &p, true).await?;
            }
            Service::Nas => {
                nas::status(core, &p).await?;
            }
        }
    }
    Ok(profiles
        .plan(core, service, &p)
        .status(profiles.choices(&p)))
}
