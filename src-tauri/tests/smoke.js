(() => {
  const send = (channel, payload = null) => window.__TAURI_INTERNALS__.invoke('player',{channel,payload});
  const checks = [], errors = [];
  const delay = ms => new Promise(r => setTimeout(r, ms));
  const check = (condition, what) => {
    if (!condition) throw new Error(what);
    checks.push(what);
  };
  const wait = async (what, test) => {
    const deadline = Date.now() + 6000;
    do {
      const hit = await test();
      if (hit) { checks.push(what); return hit; }
      await delay(50);
    } while (Date.now() < deadline);
    throw new Error('timeout: ' + what);
  };
  const el = s => document.querySelector(s);
  const button = a => el('button[aria-label="' + a + '"]');
  const tab = (group, label) => [...document.querySelectorAll('[aria-label="' + group + '"] button')]
    .find(item => item.textContent === label);
  const centeredInWindow = rect => Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2) < 1;
  window.addEventListener('error', e => errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)));
  async function run() {
    await wait('UI', () => window.dlsitePlayer && el('.local-library-page'));
    await wait('first launch shows recent playback', () => button('播放列表')?.getAttribute('aria-current') === 'page'
      && tab('播放列表分类','最近播放')?.getAttribute('aria-pressed') === 'true'
      && el('.recent-start img')?.naturalWidth > 0 && button('连接 Kikoeru'));
    (await wait('open comic library', () => button('打开音声漫画')?.matches(':enabled') && button('打开音声漫画'))).click();
    const comicTab = name => tab('音声漫画来源',name);
    const comicSetup = () => el('.comic-source-start .voice-comic-primary-button');
    await wait('local comic setup page', () => comicTab('本地音声漫画')?.getAttribute('aria-pressed')==='true'
      && comicSetup()?.textContent==='添加文件夹');
    comicTab('远程音声漫画').click();
    await wait('remote comic setup page', () => comicTab('远程音声漫画')?.getAttribute('aria-pressed')==='true'
      && comicSetup()?.textContent==='连接服务' && !el('.comic-remote-dialog'));
    comicSetup().click();
    await wait('remote comic setup opens', () => el('.comic-remote-dialog input[name="serviceUrl"]') && el('.comic-remote-dialog input[name="token"]'));
    el('.comic-remote-dialog button[aria-label="关闭"]').click();
    await wait('cancel keeps remote setup page', () => !el('.comic-remote-dialog') && comicSetup()?.textContent==='连接服务');
    button('播放列表').click();
    await wait('back to quick start', () => button('连接 Kikoeru'));
    check(!button('设置自建库下载'), 'no download setup required at startup');
    button('偏好设置').click();
    (await wait('optional independent service', () => button('添加下载服务'))).click();
    await wait('independent setup opens', () => el('input[name="serviceUrl"]') && el('input[name="token"]'));
    check(!el('input[name="nasDownloadMode"]') && !el('input[aria-label="启用自建库下载"]'), 'native download is built in');
    button('播放列表').click();
    await wait('quick start restored', () => button('连接 Kikoeru'));
    const {invoke} = window.dlsitePlayer;
    const { version, build } = await invoke('app:version');
    check(version.length > 0 && /^[1-9]\d*$/.test(build), 'version');
    button('偏好设置').click();
    await wait('settings',()=>el('.settings-version') && el('[name="libraryPageSize"]'));
    const versionLabel = `版本 ${version} · Build ${build}`;
    check(el('.settings-version').textContent === versionLabel, versionLabel);
    const settings = el('.settings-view');
    const lightChoice = await wait('appearance ready',()=>el('input[name="appearance"][value="light"]:enabled'));
    lightChoice.click();
    await wait('light setting applied',()=>lightChoice.checked && document.documentElement.dataset.theme==='light');
    const darkChoice = el('input[name="appearance"][value="dark"]');
    darkChoice.click();
    await wait('dark setting applied',()=>darkChoice.checked && document.documentElement.dataset.theme==='dark');
    const systemChoice = el('input[name="appearance"][value="system"]');
    systemChoice.click();
    await wait('system setting restored',()=>systemChoice.checked && document.documentElement.dataset.theme===
      (matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'));
    check(settings.querySelector('[name="libraryPageSize"]').value==='40','40 works by default');
    const backSeconds = el('[name="playbackSeekBackwardSeconds"]');
    const rightClick = node => node.dispatchEvent(new MouseEvent('contextmenu',{
      bubbles:true,cancelable:true,button:2,clientX:210,clientY:260
    }));
    const menuItem = text => [...document.querySelectorAll('[role="menuitem"]')].find(item=>item.textContent===text);
    check(!rightClick(settings) && !el('[role="menu"]'),'blank areas suppress WebView menus silently');
    check(!rightClick(backSeconds),'settings input suppresses native context menu');
    await wait('custom editor menu',()=>menuItem('粘贴'));
    check(document.activeElement===backSeconds,'editing menu retains focus');
    backSeconds.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    await wait('dismiss editor menu',()=>!el('[role="menu"]'));
    check(backSeconds.value==='15' && el('[name="playbackSeekForwardSeconds"]').value==='15','15 second seek defaults');
    check(!settings.querySelector('nav, a[href^="#settings-"]'),'no section navigation');
    check(!('legacy' in window.dlsitePlayer) && !settings.innerText.includes('旧版资料库'),'no legacy import');
    if (window.dlsitePlayer.platform==='darwin' && settings.clientWidth>=950 && settings.clientHeight>=720) {
      check(settings.scrollHeight<=settings.clientHeight+1,'settings fit default window');
    }
    const help = button('了解媒体缓存');
    help.click();
    const tip = await wait('media cache help',()=>el('.settings-media-cache [role="tooltip"]:not([hidden])'));
    check(tip.innerText.includes('在本机缓存远程音视频') && tip.offsetHeight>0,'visible cache description');
    help.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    await wait('dismiss cache help',()=>tip.hidden);
    await wait('independent download settings ready',()=>button('添加下载服务')?.matches(':enabled'));
    const showKikoeru = el('input[aria-label="显示 Kikoeru 入口"]');
    showKikoeru.click();
    await wait('hide Kikoeru only',()=>!button('添加Kikoeru 服务器') && button('在线库'));
    el('.settings-save-notice .notice-message').click();
    await wait('acknowledge save notice',()=>!el('.settings-save-notice'));
    showKikoeru.click();
    await wait('restore Kikoeru',()=>button('在线库') && button('添加Kikoeru 服务器'));
    button('添加Kikoeru 服务器').click();
    await wait('connection form',()=>el('.settings-view .settings-card-footer'));
    settings.scrollTop=settings.scrollHeight;
    await wait('scroll to preferences',()=>el('.settings-version').getBoundingClientRect().bottom<=settings.getBoundingClientRect().bottom+1);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(backSeconds,'12');
    backSeconds.dispatchEvent(new Event('input',{bubbles:true}));
    const notice = await wait('settings autosave',()=>localStorage.getItem('playback.seekBackwardSeconds')==='12'
      && el('.settings-save-notice'));
    const toast = notice.getBoundingClientRect(), area = settings.getBoundingClientRect();
    check(notice.innerText==='已应用修改' && centeredInWindow(toast)
      && area.bottom-toast.bottom>0 && area.bottom-toast.bottom<40,'save confirmation centered in window near bottom');
    await wait('save confirmation disappears',()=>!notice.isConnected);
    button('本地音声').click();
    await wait('empty local library opens cached works',()=>tab('本地内容','已缓存')?.getAttribute('aria-pressed')==='true');
    tab('本地内容','本机文件').click();
    await wait('back to library',()=>tab('本地内容','本机文件')?.getAttribute('aria-pressed')==='true');
    const rootPath = await send('smoke:fixture');
    const scan = await invoke('library:scan', { rootPath,rootType:'local',workDirectoryDepth:0 });
    check(scan.works.length===1 && scan.works[0].filesDeferred && !scan.works[0].mediaFiles.length,'native scan');
    const [card] = await invoke('library:listWorks');
    check(card.audioCount===2 && card.videoCount===(window.dlsitePlayer.platform==='darwin'?2:1) && card.hasSubtitles,'summary');
    check((await invoke('library:searchMedia','01.WAV'))[0]===card.id,'file search');
    const files = await invoke('library:workFiles',card.id);
    const subtitle = files.mediaFiles.find(f=>f.relativePath==='01.wav').matchedSubtitle;
    check((await invoke('subtitle:parse',{path:subtitle.url}))[0].sourceText==='测试字幕','matched lyrics');
    check((await invoke('library:listRoots',{checkReachability:false})).length===1,'one granted source');
    const other=await send('library:scan',{rootPath:rootPath+'/..',rootType:'local'}).then(()=>true,()=>false);
    check(!other,'unapproved root blocked');
    const list = await invoke('collection:create',{name:'试听'});
    await invoke('collection:addWork',{collectionId:list.id,workId:card.id});
    check((await invoke('collection:list'))[0].workIds[0]===card.id,'collection');
    const duplicate=await window.dlsitePlayer.addCollectionWorks(list.id,[card.id,card.id]);
    check(duplicate.added===0 && duplicate.existing===2 && !duplicate.failed,'batch duplicates');
    await wait('cover',()=>el('.work-card-main img')?.naturalWidth>0);
    el('.work-favorite').click();
    await wait('favorite',async()=> (await invoke('favorite:list'))[0]?.id===card.id);
    check(!rightClick(el('.work-card-main img')),'card context menu overrides WebView');
    (await wait('card actions',()=>menuItem('查看作品详情'))).click();
    await wait('detail',()=>button('播放音轨 01.wav'));
    const bounds = selector => el(selector).getBoundingClientRect();
    button('编辑标题').click();
    const edit = await wait('edit detail title',()=>el('input[aria-label="作品标题"]'));
    const longTitle = '测试音声 · ' + '雨落山间与远处的海岸线 '.repeat(15).trimEnd();
    edit.focus();
    await wait('title editor focused',()=>document.activeElement===edit);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(edit,longTitle);
    edit.dispatchEvent(new Event('input',{bubbles:true}));
    await wait('title entered',()=>edit.value===longTitle);
    edit.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
    await wait('title saved',()=>el('.work-detail-stage-title h1')?.textContent===longTitle);
    const fold = await wait('long title collapses',()=>el('.work-detail-title-toggle[aria-expanded="false"]'));
    const titleHeight = () => bounds('.work-detail-stage-title h1').height;
    const folded = titleHeight();
    fold.click();
    await wait('expand detail title',()=>titleHeight()>folded);
    fold.click();
    await wait('collapse detail title',()=>titleHeight()===folded);
    const hero = bounds('[data-tauri-stage]');
    const cover = bounds('.work-detail-cover-frame');
    check(cover.width / hero.width > .32 && cover.width / hero.width < .36, 'larger detail cover');
    const swipe = async (node, direction) => {
      const rect = node.getBoundingClientRect();
      if (window.dlsitePlayer.platform==='darwin') {
        check(window.dlsitePlayer.nativeGallerySwipes, 'native gallery gestures connected');
        const distance = direction * rect.width * .4;
        const pan = (dx, phase) => send('smoke:gallerySwipe',
          [rect.left+rect.width/2, innerHeight-rect.top-rect.height/2, dx, phase]);
        const image = node.closest('.artwork-viewer').querySelector('img:not([aria-hidden])');
        const origin = image.getBoundingClientRect().left;
        await pan(direction * 4, 'start');
        await pan(distance, 'move');
        if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
          await wait('trackpad follows before release', () =>
            Math.abs(image.getBoundingClientRect().left - origin + distance) < 1);
        }
        await pan(distance, 'end');
      } else {
        node.dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaX:direction,deltaMode:2}));
      }
    };
    const checkSlide = async (name, reel, direction) => {
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        await wait(name+' slides with adjoining pages',()=>{
          const next = reel.querySelector('img[data-slide="'+direction+'"]:not([data-outgoing])');
          const last = reel.querySelector('img[data-outgoing]');
          if (!next?.naturalWidth || !last?.naturalWidth) return false;
          const frame = reel.getBoundingClientRect();
          const incoming = next.getBoundingClientRect(), outgoing = last.getBoundingClientRect();
          const offset = (incoming.left-frame.left)*(direction==='next'?1:-1);
          if (reel.closest('[aria-modal]') && !coversPlayer(reel.parentElement)) {
            throw new Error(name+' exposed player controls during slide');
          }
          return offset>1 && offset<frame.width-1 && Math.abs(Math.abs(incoming.left-outgoing.left)-frame.width)<1;
        });
      }
      await wait(name+' settles',()=>!reel.dataset.moving && !reel.querySelector('[data-outgoing]'));
      const viewer = reel.closest('[aria-modal]');
      if (viewer) {
        const position = viewer.querySelector('.work-detail-cover-position');
        await wait(name+' shows page number',()=>getComputedStyle(position).visibility==='visible'
          && getComputedStyle(position).opacity==='1');
        await wait(name+' fades page number',()=>getComputedStyle(position).visibility==='hidden'
          && getComputedStyle(position).opacity==='0');
        check(coversPlayer(viewer),'page number hides without leaving '+name);
      }
    };
    const coversPlayer = viewer => {
      const hidden = selector => getComputedStyle(el(selector)).visibility==='hidden';
      return hidden('.sidebar') && hidden('.player-bar') && getComputedStyle(viewer).backgroundColor==='rgb(9, 10, 14)'
        && (!viewer.showPopover || viewer.matches(':popover-open'))
        && viewer.contains(document.elementFromPoint(24,innerHeight/2))
        && viewer.contains(document.elementFromPoint(innerWidth/2,innerHeight-20));
    };
    const checkZoom = async (name, viewer, opening) => {
      const reel = viewer.querySelector('.gallery-reel');
      if (reel.animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        await wait(name+' scales between the cover and window centers',()=>{
          const slot = viewer.parentElement.getBoundingClientRect();
          const rect = reel.getBoundingClientRect();
          const start = slot.left+slot.width/2;
          const progress = (rect.left+rect.width/2-start)/(innerWidth/2-start);
          return progress>0.005 && progress<0.995 && rect.width<innerWidth
            && Math.abs(rect.width/rect.height-innerWidth/innerHeight)<0.01;
        });
      }
      await wait(name+' settles',()=>viewer.hasAttribute('aria-modal')===opening && !reel.getAnimations().length);
      check(opening ? coversPlayer(viewer) : getComputedStyle(el('.sidebar')).visibility==='visible',
        name+' keeps the correct layer visible');
      if (opening) {
        const position = viewer.querySelector('.work-detail-cover-position');
        check(document.activeElement===viewer && !viewer.querySelector('button')
          && getComputedStyle(position).visibility==='hidden', name+' opens without controls or page number');
      }
    };
    const picture = await wait('detail artwork ready',()=>el('.work-detail-cover[data-ready]'));
    const expand = picture.closest('.gallery-reel');
    check(!el('.work-detail-cover-frame button') && expand.getAttribute('aria-haspopup')==='dialog','no overlay on compact cover');
    picture.click();
    const viewer = await wait('fullscreen artwork',()=>el('.work-detail-cover-view[aria-modal]'));
    await checkZoom('detail zoom in',viewer,true);
    const full = viewer.getBoundingClientRect();
    check(full.width===innerWidth && full.height===innerHeight && picture===el('.work-detail-cover')
      && getComputedStyle(picture).objectFit==='contain' && viewer.contains(document.elementFromPoint(3,innerHeight-3)),
      'same image covers workspace, rail and transport');
    await swipe(viewer,1);
    await checkSlide('detail fullscreen',viewer.querySelector('.gallery-reel'),'next');
    const turned = await wait('fullscreen swipe',()=>el('.work-detail-cover')!==picture && el('.work-detail-cover[data-ready]'));
    turned.click();
    await checkZoom('detail zoom out after swipe',viewer,false);
    await wait('click image to exit',()=>!viewer.hasAttribute('aria-modal'));
    check(el('.work-detail-cover')===turned && document.activeElement===expand,'retain image and focus');
    await swipe(turned,-1);
    await checkSlide('detail cover',viewer.querySelector('.gallery-reel'),'previous');
    await wait('detail reverse swipe',()=>el('.work-detail-cover')===picture);
    picture.click();
    await wait('reopen fullscreen',()=>viewer.hasAttribute('aria-modal'));
    viewer.click();
    await wait('click background to exit',()=>!viewer.hasAttribute('aria-modal'));
    el('#work-detail-images-tab').click();
    // Adjacent panes may already be mounted but inert during a tab switch.
    const thumb = await wait('image tab',()=>el('#work-detail-images button[aria-label="预览图片 frame.png"]'));
    thumb.focus({preventScroll:true});
    thumb.click();
    const preview = await wait('file preview',()=>el('.lightbox-content'));
    await wait('preview starts on selected file',()=>preview.scrollLeft===innerWidth
      && preview.querySelector('img[alt="frame.png"]')?.naturalWidth>0);
    const shade = preview.parentElement.querySelector('.image-shade');
    check(preview.clientWidth===innerWidth && preview.clientHeight===innerHeight
      && shade?.clientWidth===innerWidth && shade.clientHeight===innerHeight
      && getComputedStyle(shade).backgroundColor==='rgb(0, 0, 0)'
      && ![...preview.querySelectorAll('button')].some(b=>b.offsetWidth),
      'black file preview covers the full window without visible controls');
    preview.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true,cancelable:true}));
    await wait('preview keyboard paging',()=>!preview.dataset.panning && preview.scrollLeft===0);
    rightClick(preview);
    (await wait('preview context menu',()=>menuItem('下一张图片'))).click();
    await wait('preview context paging',()=>!preview.dataset.panning && preview.scrollLeft===innerWidth);
    preview.querySelector('img[alt="frame.png"]').click();
    await wait('preview click restores detail focus',()=>!el('.lightbox-overlay') && document.activeElement===thumb);
    el('#work-detail-tracks-tab').click();
    await wait('tracks after preview',()=>el('#work-detail-tracks button[aria-label="播放音轨 01.wav"]'));
    const listAction = el('.work-detail-collection-button');
    check(listAction && bounds('.work-detail-primary-action').right < listAction.getBoundingClientRect().left,'detail action alignment');
    listAction.click();
    const newList = await wait('create and add picker',()=>el('input[aria-label="新列表名称"]'));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(newList,'睡前听');
    newList.dispatchEvent(new Event('input',{bubbles:true}));
    (await wait('enable create and add',()=>el('.detail-collection-dialog button[type="submit"]:enabled'))).click();
    await wait('saved from detail', async()=>!el('.detail-collection-dialog')
      && (await invoke('collection:list')).some(row=>row.name==='睡前听'&&row.workIds.includes(card.id)));
    check(!(await invoke('library:listWorks'))[0].lastPlayedAt,'list addition keeps history empty');
    button('播放列表').click();
    const favorites = await wait('playlist categories',()=>tab('播放列表分类','我喜欢的'));
    check(!rightClick(favorites) && !el('[role="menu"]'),'built-in favorites cannot be deleted');
    tab('播放列表分类','自建列表').click();
    const savedList = await wait('custom collection in directory',()=>button('睡前听'));
    check(!rightClick(savedList),'custom collection intercepts menu');
    (await wait('collection delete command',()=>menuItem('删除列表'))).click();
    const dialog=await wait('delete confirmation',()=>el('#delete-collection-title'));
    check(dialog.textContent.includes('睡前听') && document.activeElement.textContent==='取消','confirm only intended list');
    document.activeElement.click();
    await wait('cancel keeps list',()=>!el('#delete-collection-title') && button('睡前听'));
    rightClick(button('睡前听'));
    (await wait('repeat deletion',()=>menuItem('删除列表'))).click();
    (await wait('confirm deletion',()=>el('[role="alertdialog"] .danger-button'))).click();
    await wait('directory and stored collections updated',async()=>!button('睡前听')
      && !(await invoke('collection:list')).some(row=>row.name==='睡前听'));
    check((await invoke('library:listWorks')).some(item=>item.id===card.id),'delete keeps work');
    el('.app-notice .notice-message')?.click();
    button('本地音声').click();
    (await wait('imported work opens under local files',()=>el('.work-card-main'))).click();
    await wait('work detail still playable',()=>button('播放音轨 01.wav'));
    rightClick(button('播放音轨 01.wav'));
    (await wait('play from track menu',()=>menuItem('播放'))).click();
    const audio=await wait('audio',()=>{const a=el('audio');return a && !a.paused && a.currentTime>0.1 && a;});
    audio.currentTime=3;
    await wait('seek',()=>audio.currentTime>3);
    audio.pause();
    await wait('playback state',async()=> (await invoke('playback:getState',files.mediaFiles.find(f=>f.type==='audio').path))?.positionMs>=3000);
    audio.currentTime=4.25;
    await wait('paused seek persisted',async()=>{
      const state=await invoke('playback:getState',files.mediaFiles.find(f=>f.type==='audio').path);
      return state && Math.abs(state.positionMs-4250)<35;
    });
    const drag = async (media, slider, target) => {
      let seeks=0;
      const count=()=>seeks++;
      media.addEventListener('seeking',count);
      const pointer=type=>new PointerEvent(type,{bubbles:true,button:0,pointerId:1,isPrimary:true});
      const initial=media.currentTime;
      slider.dispatchEvent(pointer('pointerdown'));
      for (let i=0;i<20;i++) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,String(target-1.9+i/10));
        slider.dispatchEvent(new Event('input',{bubbles:true}));
      }
      await delay(60);
      check(seeks===0 && Math.abs(media.currentTime-initial)<.05,media.tagName+' drag preview');
      window.dispatchEvent(pointer('pointerup'));
      await wait(media.tagName+' exact release',()=>!media.seeking && Math.abs(media.currentTime-target)<.05);
      media.removeEventListener('seeking',count);
      check(seeks===1 && media.paused, media.tagName+' single paused seek');
    };
    await drag(audio,el('.player-bar .playback-range'),6);
    const repeat=el('.player-bar .playback-repeat');
    for (const label of ['列表循环','单曲循环','循环已关闭']){
      repeat.click();
      await wait(label,()=>repeat.getAttribute('aria-label').startsWith(label));
    }
    const shuffle=button('随机播放');
    shuffle.click();
    await wait('shuffle',()=>shuffle.getAttribute('aria-pressed')==='true');
    const queueButton=button('播放队列');
    queueButton.click();
    const row=await wait('queue',()=>button('播放队列第 1 项：01'));
    row.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,bubbles:true,cancelable:true}));
    await wait('reorder',()=>button('播放队列第 2 项：01')?.getAttribute('aria-pressed')==='true');
    check(Math.abs(audio.currentTime-6)<.05 && audio.paused,'queue retained time');
    queueButton.click();
    await invoke('settings:update',{key:'app.appearance',value:'light'});
    await wait('light library',()=>document.documentElement.dataset.theme==='light');
    const style = selector => getComputedStyle(el(selector));
    const lightRail = style('.sidebar').backgroundColor;
    const lightDock = style('.player-bar').backgroundImage;
    const bar = el('.player-bar');
    const timeline = el('.player-bar .playback-range');
    const pointer = type => new PointerEvent(type,{bubbles:true,pointerId:1,button:0,isPrimary:true});
    timeline.dispatchEvent(pointer('pointerdown'));
    bar.dispatchEvent(pointer('pointerup'));
    bar.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));
    await delay(60);
    // The transition marker is present with an empty value in both directions.
    const playerInMotion = () => document.documentElement.hasAttribute('data-player-motion');
    check(!el('.audio-now-playing') && !playerInMotion(),'drag release does not open player');
    const animated = document.startViewTransition && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    bar.click();
    if (animated) check(playerInMotion(),'player expands from bar');
    await wait('cream audio stage',()=>el('.app-shell[data-cream-player] .audio-now-playing'));
    await wait('player expansion settled',()=>!playerInMotion());
    const wideTitle = bounds('.now-playing-work-title h1');
    const art = bounds('.now-playing-gallery-art');
    const reading = bounds('.now-playing-content');
    check(wideTitle.bottom<=art.top && wideTitle.bottom<=reading.top && wideTitle.width>art.width*1.9,'full width title');
    await wait('full width overflow detected',()=>el('.now-playing-work-title [data-overflow="true"]'));
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      await wait('long title marquee',()=>el('.now-playing-work-title .overflow-title-text').getAnimations().some(a=>a.playState==='running'));
    }
    check(art.bottom<=bounds('.now-playing-gallery-track').top && el('.now-playing-gallery-track').innerText==='01','track below artwork');
    check(Math.abs(art.top-reading.top)<2 && !el('.now-playing-panel .now-playing-heading'),'lyrics use full column');
    const playingPhoto = () => el('.now-playing-gallery-image:not([aria-hidden])');
    await wait('loaded artwork',()=>playingPhoto()?.naturalWidth>0);
    const userSelect = node => getComputedStyle(node).webkitUserSelect || getComputedStyle(node).userSelect;
    check(userSelect(el('.app-shell'))==='none' && userSelect(el('.now-playing-gallery'))==='none',
      'WebView suppresses artwork and player selection');
    const context = node => node.dispatchEvent(new MouseEvent('contextmenu',{
      bubbles:true,cancelable:true,button:2,clientX:art.x+50,clientY:art.y+50
    }));
    check(!context(el('.now-playing-gallery-art')),'artwork prevents native context menu');
    const imageMenu = await wait('photo commands',()=>el('[role="menu"][aria-label="图片浏览"]'));
    check(imageMenu.getBoundingClientRect().width>0 && imageMenu.querySelectorAll('[role="menuitem"]').length>=2,
      'photo menu visible');
    imageMenu.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    await wait('dismiss photo menu only',()=>!imageMenu.isConnected && el('.audio-now-playing'));
    // The detail reel can remain mounted behind the expanded player.
    const reel = playingPhoto().closest('.gallery-reel');
    // Untrusted test events have no system pointer to capture.
    const originalCapture = reel.setPointerCapture;
    reel.setPointerCapture = ()=>{};
    const pan = (type,x) => reel.dispatchEvent(new PointerEvent(type,{
      bubbles:true,cancelable:true,pointerId:42,pointerType:'mouse',button:0,isPrimary:true,clientX:x,clientY:art.y+60
    }));
    const photo = playingPhoto();
    const startX = photo.getBoundingClientRect().left;
    check(!pan('pointerdown',art.x+30),'artwork cancels WebView default drag');
    pan('pointermove',art.x+150);
    await wait('filmstrip tracks mouse with adjacent image',()=>
      Math.abs(photo.getBoundingClientRect().left-startX-120)<1 && reel.querySelectorAll('img:not([hidden])').length===2);
    pan('pointercancel',art.x+150);
    reel.setPointerCapture = originalCapture;
    await wait('cancelled pan returns to cover',()=>!reel.dataset.moving && Math.abs(photo.getBoundingClientRect().left-startX)<1);
    await swipe(reel,1);
    await checkSlide('player cover',reel,'next');
    await wait('player swipe',()=>playingPhoto()!==photo && !reel.dataset.moving && playingPhoto()?.dataset.ready);
    const secondary = playingPhoto();
    secondary.click();
    const zoom = await wait('player photo opens fullscreen',()=>el('.now-playing-gallery [aria-modal]'));
    await checkZoom('player zoom in',zoom,true);
    check(zoom.contains(secondary) && zoom.contains(document.elementFromPoint(3,innerHeight-3))
      && reel.clientWidth===innerWidth && reel.clientHeight===innerHeight,'fullscreen on top of player controls');
    await swipe(reel,-1);
    await checkSlide('player fullscreen',reel,'previous');
    await wait('player reverse swipe',()=>playingPhoto()?.src===photo.src && !reel.dataset.moving && playingPhoto()?.dataset.ready);
    playingPhoto().click();
    await checkZoom('player zoom out after swipe',zoom,false);
    await wait('single click exits to player',()=>!zoom.hasAttribute('aria-modal') && reel.clientWidth<innerWidth);
    playingPhoto().click();
    await wait('open playing cover',()=>zoom.hasAttribute('aria-modal'));
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    await wait('Esc leaves player active',()=>!zoom.hasAttribute('aria-modal') && el('.audio-now-playing') && audio===el('audio'));
    for (const [label, direction] of [['下一张图片','next'],['上一张图片','previous']]) {
      button(label).click();
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
        await wait(direction+' image transition',()=>el('.now-playing-gallery-image[data-slide="'+direction+'"]'));
      }
      await wait(direction+' transition settled',()=>!el('[data-outgoing]') && playingPhoto()?.dataset.ready);
    }
    const backdrop = await wait('artwork tint',()=>el('.now-playing-backdrop canvas'));
    check(style('.sidebar').backgroundColor===lightRail && style('.player-bar').backgroundImage===lightDock,
      'light rail and controls retained');
    check(getComputedStyle(backdrop.parentElement,'::after').backgroundImage.includes('251, 248, 244'),
      'light artwork veil');
    await wait('previous lyric stays highlighted in the gap',()=>el('.now-playing-lyrics p.active')?.textContent==='测试字幕');
    check(!el('.player-extra select') && audio.playbackRate===1,'normal audio speed without bottom selector');
    check(button('后退12秒') && button('前进15秒'),'custom and default intervals in player');
    audio.dispatchEvent(new Event('error'));
    const warning = await wait('playback notice',()=>el('.app-notice-error'));
    check(centeredInWindow(warning.getBoundingClientRect()),'notice centered with sidebar open');
    button('收起侧边栏').click();
    await wait('narrow sidebar',()=>bounds('.sidebar').width<69);
    check(centeredInWindow(warning.getBoundingClientRect()),'notice centered with sidebar collapsed');
    button('展开侧边栏').click();
    await wait('restore sidebar',()=>bounds('.sidebar').width>=165);
    check(warning.querySelectorAll('button').length===1 && !warning.querySelector('svg'),'message replaces close icon');
    warning.querySelector('.notice-message span').click();
    await wait('tap notice text to acknowledge',()=>!warning.isConnected);
    check(audio===el('audio') && audio.paused && Math.abs(audio.currentTime-6)<.05 && el('.audio-now-playing'),
      'acknowledgement keeps playback and page');
    check([...bar.querySelectorAll('.player-volume-button,.player-icon-button')].every(b=>getComputedStyle(b).borderRadius==='50%'),
      'round volume, subtitles and queue');
    const cc = button('桌面字幕浮窗');
    cc.click();
    const overlay = await wait('CC opens desktop subtitles directly',async()=>{
      const o=await send('smoke:overlay');
      return o?.shown && o.width>40 && o;
    });
    check(document.documentElement.dataset.theme==='light','subtitle window preserves selected theme');
    check(cc.getAttribute('aria-pressed')==='true' && !el('.player-extra [role="dialog"]'),'CC pressed without menu');
    button('字幕设置').click();
    const popup = await wait('subtitle settings',()=>el('.now-playing-subtitle-popover'));
    const sizes = [...popup.querySelectorAll('input[type="radio"]')];
    const previews = sizes.map(input=>parseFloat(getComputedStyle(input.nextElementSibling).fontSize));
    check(sizes.length===3 && previews[0]<previews[1] && previews[1]<previews[2],'three increasing font previews');
    check(popup.querySelectorAll('select').length===1 && popup.querySelector('select').value===subtitle.path,
      'selected subtitle matches the file picker');
    const timing = popup.querySelector('[aria-label="字幕校准"]');
    const shift = timing?.querySelector('output');
    check(shift?.textContent==='无偏移' && timing.querySelector('[role="switch"]')
      && timing.querySelector('[aria-label="字幕提前 0.5 秒"]'), 'subtitle timing and spoiler controls');
    timing.querySelector('[aria-label="字幕延后 0.5 秒"]').click();
    await wait('subtitle delay adjusts',()=>shift.textContent==='延后 0.5 秒');
    timing.querySelector('[aria-label="重置字幕校准"]').click();
    await wait('subtitle delay resets',()=>shift.textContent==='无偏移');
    sizes[2].click();
    await wait('larger lyrics and native overlay',async()=>el('.now-playing-lyrics').dataset.fontScale==='large'
      && (await send('smoke:overlay'))?.width>overlay.width);
    button('字幕设置').click();
    cc.click();
    await wait('CC closes desktop subtitles only',async()=>cc.getAttribute('aria-pressed')==='false'
      && !(await send('smoke:overlay'))?.shown && el('.now-playing-lyrics p.active'));
    const cueColor = style('.now-playing-lyrics p.active').color;
    check(cueColor!==style('.now-playing-lyrics p:not(.active)').color,'current lyric contrast');
    await invoke('settings:update',{key:'app.appearance',value:'dark'});
    await wait('dark audio stage',()=>el('.app-shell.player-expanded:not([data-cream-player])')
      && style('.sidebar').backgroundColor!==lightRail && style('.now-playing-lyrics p.active').color!==cueColor);
    await invoke('settings:update',{key:'app.appearance',value:'light'});
    await wait('restore cream stage',()=>el('[data-cream-player]') && style('.now-playing-lyrics p.active').color===cueColor);
    check(audio===el('audio') && audio.paused && Math.abs(audio.currentTime-6)<.05,'appearance retains playback');
    el('.player-time').click();
    if (animated) check(playerInMotion(),'player collapses to bar');
    const videos = await wait('return from cream player',()=>el('#work-detail-videos-tab'));
    await wait('player collapse settled',()=>!playerInMotion());
    check(bar===el('.player-bar') && audio===el('audio') && audio.paused && Math.abs(audio.currentTime-6)<.05,
      'bar and playback survive both transitions');
    await invoke('subtitleWindow:update',{text:'黄昏时分\n夕暮れ'});
    await invoke('subtitleWindow:show');
    await wait('overlay fits',async()=>{const o=await send('smoke:overlay');return o?.shown&&o.width>40;});
    await invoke('subtitleWindow:update',{text:''});
    await wait('hide empty lyrics',async()=>!(await send('smoke:overlay'))?.shown);
    await invoke('subtitleWindow:hide');
    videos.click();
    (await wait('open video list',()=>button('播放视频 03.mp4'))).click();
    const video=await wait('video',()=>{const v=el('video');return v&&!v.paused&&v.videoWidth>0&&v.currentTime>0.1&&v;});
    video.currentTime=15;
    await wait('video seek',()=>video.currentTime>15);
    video.pause();
    check(!audio.hasAttribute('src'),'previous audio released');
    await wait('video seek settled',()=>!video.seeking && video.paused);
    await drag(video,el('.now-playing-progress .playback-range') || el('.player-bar .playback-range'),12);
    if (window.dlsitePlayer.platform==='darwin'){
      const mkv=files.mediaFiles.find(f=>f.relativePath==='04.mkv');
      const probe=document.createElement('video');
      probe.muted=true;probe.playsInline=true;
      document.body.appendChild(probe);
      probe.src=mkv.url;
      await probe.play();
      await wait('MKV remux',()=>probe.videoWidth>0 && probe.currentTime>0.2);
      probe.currentTime=2;
      await wait('MKV seek',()=>probe.currentTime>2);
      probe.pause();probe.remove();
    }
    button('停止播放').click();
    await wait('stopped video released',()=>!video.isConnected && !video.hasAttribute('src'));
    await invoke('settings:update',{key:'app.appearance',value:'dark'});
    await wait('dark',()=>document.documentElement.dataset.theme==='dark');
    await invoke('settings:update',{key:'app.appearance',value:'light'});
    await wait('light',()=>document.documentElement.dataset.theme==='light');
    check((await invoke('mediaCache:stats')).maxBytes===5*1024**3,'cache settings');
    const platform=window.dlsitePlayer.platform;
    if (platform==='win32'){
      check(!!el('.window-titlebar'),'custom title bar');
      const before=await invoke('window:isMaximized');
      await invoke('window:toggleMaximize');
      await wait('maximize',async()=>await invoke('window:isMaximized')!==before);
      await invoke('window:toggleMaximize');
      await wait('restore window',async()=>await invoke('window:isMaximized')===before);
      await invoke('settings:update',{key:'app.closeToTray',value:true});
    }
    if(platform==='darwin'||platform==='win32'){
      const cycle=await send('smoke:closeAndReopen');
      check(cycle.hidden && cycle.reopened,'hide and reopen');
      if(platform==='win32'){
        check(cycle.tray,'tray icon registered');
        await invoke('settings:update',{key:'app.closeToTray',value:false});
      }
    }
    check(!errors.length,'no UI errors');
    return send('smoke:result',{ok:true,checks});
  }
  window.addEventListener('DOMContentLoaded',()=>void run().catch(e=>{
    const a=el('audio'),v=el('video');
    void send('smoke:result',{ok:false,checks,reason:String(e),errors,body:document.body.innerText.slice(0,600),
      audio:[a?.error?.code,a?.readyState,a?.paused],video:[v?.error?.code,v?.readyState,v?.paused]});
  }),{once:true});
})();
