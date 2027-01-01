// A changed host digest should replace one image in every visible surface.
// Use neutral in-memory color cards and a simulated loopback gateway.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";

const bundle = await build({
  bundle:true, write:false, jsx:"automatic", minify:true, outdir:"memory",
  define:{"process.env.NODE_ENV":'"production"'}, loader:{".png":"dataurl",".jpg":"dataurl",".webp":"dataurl"},
  stdin:{resolveDir:process.cwd(),loader:"tsx",contents:`
    import {createRoot} from "react-dom/client";
    import {useState} from "react";
    import {CardArtwork} from "./src/renderer/components/CardArtwork";
    import {WorkImage} from "./src/renderer/components/WorkImageTile";
    import {imageChanged} from "./src/renderer/hooks/coverPool";
    const key="1".repeat(64), handle=location.origin+"/kuma/"+"b".repeat(32)+"/image";
    const url=handle+"0".repeat(32)+key+"/file.jpg";
    const attachment=handle+"2".repeat(64)+"."+"a".repeat(46)+"/file.jpg";
    window.dlsitePlayer={isTauri:true,isMobile:window.mobile,platform:window.platform,
      recoverGateway:async()=>({restarted:false}),
      readWorkImage:window.mobile ? undefined : async src=>(await fetch(src)).arrayBuffer()};
    window.replace=(index)=>imageChanged(String(index).repeat(64));
    function Fixture(){
      const [card,toggle]=useState(true);
      window.toggle=toggle;
      return <>
        {card && <CardArtwork eager url={url} alt="card"/>}
        <WorkImage src={url} alt="cover"/>
        <WorkImage src={attachment} alt="photo"/>
        <WorkImage src={attachment} alt="full"/>
      </>;
    }
    createRoot(document.body.appendChild(document.createElement("main"))).render(<Fixture/>);
  `},
});
const app=bundle.outputFiles.find(f=>f.path.endsWith(".js")).text;
const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
try {
  for (const platform of ["darwin","win32","ios","android"]) {
    const mobile=["ios","android"].includes(platform);
    const reduced=["win32","android"].includes(platform);
    const page=await browser.newPage({reducedMotion:reduced?"reduce":"no-preference"});
    const errors=[];
    page.on("pageerror",e=>errors.push(e));
    const home="http://127.0.0.1:54603/";
    let versions=[0,0],images;
    const reads=[0,0];
    await page.route(/^https?:/,async route=>{
      const url=route.request().url();
      if (url===home) return route.fulfill({body:"<html><body></body></html>",contentType:"text/html"});
      const i=url.includes("2222222222222222.")?1:0;
      reads[i]++;
      return route.fulfill({headers:{"cache-control":"no-store"},contentType:"image/jpeg",body:images[versions[i]]});
    });
    await page.goto(home);
    images=(await page.evaluate(({mobile,platform})=>{
      Object.assign(window,{platform,mobile,fades:[]});
      const animate=Element.prototype.animate;
      Element.prototype.animate=function(frames,options){
        if (options?.duration===190) window.fades.push(this.alt);
        return animate.call(this,frames,options);
      };
      return [0,1].map(i=>{
        const c=document.createElement("canvas"); c.width=150+i*40; c.height=100;
        const ctx=c.getContext("2d");ctx.fillStyle=i?"#bada55":"#5050aa";ctx.fillRect(0,0,c.width,100);
        return c.toDataURL("image/jpeg").split(",")[1];
      });
    },{mobile,platform})).map(data=>Buffer.from(data,"base64"));
    await page.addScriptTag({content:app});
    const ready=async (cover,photo)=>page.waitForFunction(([cover,photo])=>{
      const loaded=name=>document.querySelector('img[alt="'+name+'"]')?.naturalWidth;
      return loaded("cover")===cover && loaded("card")===cover && loaded("photo")===photo && loaded("full")===photo;
    },[cover,photo],{timeout:5000});
    await ready(150,150);
    const first=[...reads];
    await page.evaluate(()=>window.replace(9));
    versions[1]=1;
    await page.evaluate(()=>window.replace(2));
    await ready(150,190);
    assert.equal(reads[0],first[0]);
    if (!mobile) assert.equal(reads[1],first[1]+1);
    versions[0]=1;
    await page.evaluate(()=>window.replace(1));
    await ready(190,190);
    const fades=await page.evaluate(()=>window.fades.sort());
    assert.deepEqual(fades,reduced?[]:["card","cover","full","photo"]);
    await page.evaluate(()=>window.toggle(false));
    await page.locator('[alt=card]').waitFor({state:"detached"});
    versions[0]=0;
    await page.evaluate(()=>{window.replace(1);window.toggle(true)});
    await ready(150,190);
    assert.deepEqual(errors,[]);
    console.log(platform,"live replacement, scoped update, recycled card, reduced motion =",reduced);
    await page.close();
  }
} finally {await browser.close()}
