import { test, expect } from '@playwright/test';
import { installCanvasReadback } from './fixtures/canvas-readback.mjs';
import { glyphFixtureOptions, installGlyphFixtures } from './fixtures/glyphs.mjs';
const base='/mapseekai/emap/examples/';
async function boot(page,renderer,screenPathFiltering=false){
 const requests=await installGlyphFixtures(page);
 await page.goto(base+'luma-benchmark/');await page.waitForFunction(()=>window.lumaBenchmark?.state==='idle');
 await page.evaluate(async({renderer,screenPathFiltering,glyphOptions})=>{
  lumaBenchmark.dispose();document.body.replaceChildren();
  const host=document.createElement('div');host.style.cssText='position:fixed;inset:0;width:800px;height:600px;background:#fff';document.body.append(host);
  window.progressMap=await emap.Emap.create({container:host,renderer,screenPathFiltering,preset:'viewer',...glyphOptions});
  window.progressErrors=[];progressMap.on('error',e=>progressErrors.push(String(e.error)));
  window.square=(x,y,w=1)=>[[x,y],[x+w,y],[x+w,y+w],[x,y+w],[x,y]];
  window.feature=(geometry,properties={})=>({type:'Feature',properties,geometry});
  window.largeLine=()=>feature({type:'LineString',coordinates:Array.from({length:100100},(_,i)=>[i/10000,20+Math.sin(i/4000)])});
  window.addProgressSource=async(id,features)=>{
   const source=new emap.TopologySource(id);
   await source.setData({filename:id+'.geojson',content:new TextEncoder().encode(JSON.stringify({type:'FeatureCollection',features}))});
   source.getDisplayArcs=()=>null;
   await progressMap.addSource(id,source);return source;
  };
 },{renderer,screenPathFiltering,glyphOptions:glyphFixtureOptions(page)});
 return requests;
}
async function settled(page){
 await expect.poll(()=>page.evaluate(()=>progressErrors),{timeout:30000}).toEqual([]);
 await expect.poll(()=>page.evaluate(()=>{const p=progressMap.ctx.render._painter;return p.frameComplete&&p.stats.geometryChunks.pending===0&&progressMap.ctx.render._pendingRender===0;}),{timeout:30000}).toBe(true);
}
async function pixels(page,mode='hash',at=[0,0]){
 // GPU submission and frameComplete do not guarantee a presented screenshot.
 await page.evaluate(async()=>{
  await progressMap.ctx.render._painter.gpu.waitForIdle();
  await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
 });
 const png=await page.screenshot({clip:{x:0,y:0,width:800,height:600}});
 return page.evaluate(async({png,mode,at})=>{
  const image=new Image();image.src='data:image/png;base64,'+png;await image.decode();
  const c=document.createElement('canvas');c.width=800;c.height=600;const ctx=c.getContext('2d');ctx.drawImage(image,0,0);
  if(mode==='pixel'){const p=progressMap.getTransform().project(...at);return [...ctx.getImageData(Math.round(p[0]),Math.round(p[1]),1,1).data];}
  const d=ctx.getImageData(0,0,800,600).data;let hash=2166136261,n=0,y0=600,y1=-1;
  for(let i=0;i<d.length;i++){hash=Math.imul(hash^d[i],16777619);if(i%4===0&&d[i]>150&&d[i+1]<100&&d[i+2]>150){n++;const y=Math.floor(i/4/800);y0=Math.min(y0,y);y1=Math.max(y1,y);}}
  return mode==='text'?{n,height:y1-y0+1}:{hash:hash>>>0};
 },{png:png.toString('base64'),mode,at});
}
async function srgbCenterPixel(page) {
 return page.evaluate(async () => {
  const source = progressMap.ctx.render._canvas;
  const position = progressMap.getTransform().project(0, 0);
  const x = Math.round(position[0] * source.width / source.clientWidth);
  const y = Math.round(position[1] * source.height / source.clientHeight);
  const pixels = await readCanvasPixels(source);
  const offset = (y * source.width + x) * 4;
  const alpha = pixels[offset + 3] / 255;
  return [0, 1, 2].map(channel => Math.round(pixels[offset + channel] * alpha + 255 * (1 - alpha)));
 });
}
async function dispose(page){
 const stats=await page.evaluate(async()=>{const p=progressMap.ctx.render._painter;await progressMap.dispose();return p.stats;});
 expect(stats.liveBufferBytes).toBe(0);expect(stats.geometryChunks.bytes).toBe(0);
 expect(stats.geometryChunks.triangulation?.bytes??0).toBe(0);
 await expect.poll(()=>page.workers().length).toBe(0);expect(await page.evaluate(()=>progressErrors)).toEqual([]);
}
for(const renderer of ['webgl2','webgpu']){
 test(`${renderer}: first partial frame appears before the last job and recomposition never doubles alpha`,async({page})=>{
  test.setTimeout(90000);
  await installCanvasReadback(page);
  await boot(page,renderer);
  await page.evaluate(async()=>{
   const cache=progressMap.ctx.render._painter.chunks,build=cache.worker.build.bind(cache.worker);
   const batch=cache.worker.buildBatch.bind(cache.worker);
   const hold=async(packets)=>{if(packets.some(packet=>packet.sourceId==='upper'))await new Promise(resolve=>{window.releaseUpper=resolve;});};
   cache.worker.build=async(packet,signal)=>{await hold([packet]);return build(packet,signal);};
   cache.worker.buildBatch=async(packets,signal)=>{await hold(packets);return batch(packets,signal);};
   for(const [id,color] of [['lower','#ff0000'],['upper','#0000ff']]){
    const source=await addProgressSource(id,[feature({type:'Polygon',coordinates:[square(-3,-3,6)]}),largeLine()]);
    const layer=source.getLayers().find(l=>l.geometry_type==='polygon');
    progressMap.addLayer({id,source:id,'source-layer':layer.id,type:'fill',paint:{'fill-color':color,'fill-opacity':.5,'line-width':0}});
   }
   progressMap.setExtent(new emap.Bounds(-4,-4,4,4));progressMap.render();
  });
  await expect.poll(()=>page.evaluate(()=>typeof releaseUpper==='function')).toBe(true);
  await expect.poll(()=>page.evaluate(()=>progressMap.ctx.render._painter.stats.presentation.partial)).toBeGreaterThan(0);
  expect(await page.evaluate(()=>progressMap.ctx.render._painter.frameComplete)).toBe(false);
  const presentedFirst = await pixels(page, 'pixel');
  expect(presentedFirst[0]).toBeGreaterThan(presentedFirst[2]);
  // Check alpha compositing in sRGB independently of the screenshot color profile.
  const first=await srgbCenterPixel(page);expect(first[0]).toBe(255);expect(first[1]).toBeGreaterThan(120);expect(first[1]).toBeLessThan(135);
  await page.evaluate(()=>releaseUpper());await settled(page);
  const presentedFinal = await pixels(page, 'pixel');
  expect(presentedFinal[2]).toBeGreaterThan(presentedFinal[0]);
  const final=await srgbCenterPixel(page);expect(final[2]).toBeGreaterThan(180);expect(final[0]).toBeGreaterThan(120);expect(final[0]).toBeLessThan(135);
  expect(final[1]).toBeGreaterThan(55);expect(final[1]).toBeLessThan(75);
  await page.evaluate(()=>{for(let i=0;i<5;i++)progressMap.render();});expect(await pixels(page,'pixel')).toEqual(presentedFinal);
  await dispose(page);
 });
 test(`${renderer}: navigation during initial loading does not retain an empty frame`,async({page})=>{
  await boot(page,renderer);
  await page.evaluate(async()=>{
   const worker=progressMap.ctx.render._painter.chunks.worker,held=[];
   let blocked=true;
   window.releaseFirstGeometry=()=>{blocked=false;for(const release of held.splice(0))release();};
   for(const method of ['build','buildBatch']){
    const build=worker[method].bind(worker);
    worker[method]=async(...args)=>{if(blocked)await new Promise(resolve=>held.push(resolve));return build(...args);};
   }
   const source=await addProgressSource('loading',[feature({type:'Polygon',coordinates:[square(-3,-3,6)]}),largeLine()]);
   const layer=source.getLayers().find(l=>l.geometry_type==='polygon');
   progressMap.addLayer({id:'loading',source:'loading','source-layer':layer.id,type:'fill',paint:{'fill-color':'#22bb66','line-width':0}});
   progressMap.setExtent(new emap.Bounds(-4,-4,4,4));progressMap.render();
  });
  await expect.poll(()=>page.evaluate(()=>{
   const r=progressMap.ctx.render,p=r._painter;
   return p.chunks.notification===null&&p.stats.geometryChunks.building>0&&r._pendingRender===0;
  })).toBe(true);
  await page.evaluate(()=>{
   const r=progressMap.ctx.render;
   Object.defineProperty(r._painter,'pollNavigationFrameMs',{configurable:true,value:() => 50});
   r.beginNavigation();progressMap.ctx.view._viewport.pan(20,0);r.updateNavigation();
  });
  await page.evaluate(async()=>{for(let i=0;i<3;i++)await new Promise(requestAnimationFrame);});
  expect(await page.evaluate(()=>progressMap.ctx.render._painter.stats.drawCalls)).toBe(0);
  await page.evaluate(()=>releaseFirstGeometry());
  await expect.poll(()=>page.evaluate(()=>progressMap.ctx.render._painter.stats.geometryChunks.pending)).toBe(0);
  await page.evaluate(async()=>{for(let i=0;i<3;i++)await new Promise(requestAnimationFrame);});
  const green=await pixels(page,'pixel');
  expect(green[0]).toBeLessThan(80);expect(green[1]).toBeGreaterThan(130);
  expect(await page.evaluate(()=>progressMap.ctx.render._navSnapshotTransform!==null)).toBe(true);
  await page.evaluate(()=>{delete progressMap.ctx.render._painter.pollNavigationFrameMs;progressMap.ctx.render.endNavigation();});
  await settled(page);await dispose(page);
 });
 test(`${renderer}: a huge multipart polygon culls internal triangles without new geometry uploads or missing pixels`,async({page})=>{
  test.setTimeout(120000);await boot(page,renderer);
  await page.evaluate(async()=>{
   const polygons=[];for(let y=0;y<150;y++)for(let x=0;x<150;x++)polygons.push([square(x,y,.8)]);
   const source=await addProgressSource('grid',[feature({type:'MultiPolygon',coordinates:polygons})]);
   progressMap.addLayer({id:'grid',source:'grid',type:'fill',paint:{'fill-color':'#2255cc','fill-opacity':.6,'line-width':0}});
   progressMap.setExtent(new emap.Bounds(0,0,150,150));progressMap.render();
  });await settled(page);
  const before=await page.evaluate(()=>progressMap.ctx.render._painter.stats);
  expect(before.geometryChunks.builds).toBeGreaterThan(0);
  await page.evaluate(()=>{progressMap.setExtent(new emap.Bounds(70,70,80,80));progressMap.render();});await settled(page);
  const near=await page.evaluate(()=>progressMap.ctx.render._painter.stats);
  expect(near.fillFrameCandidates).toBeGreaterThan(10000);expect(near.fillFrameSubmitted).toBeLessThan(near.fillFrameCandidates*.15);
  expect(near.uploads).toBe(before.uploads);const culled=await pixels(page);
  await page.evaluate(()=>{const c=progressMap.ctx.render._painter.chunks;for(const e of c.entries.values())for(const r of e.fillRanges)if(r)r.select=()=>({ranges:null,triangles:r.count/3,rejected:0});progressMap.render();});
  expect(await pixels(page)).toEqual(culled);
  await dispose(page);
 });
 test(`${renderer}: changed cold batch membership reuses unchanged feature triangulations`,async({page})=>{
  await boot(page,renderer);
  await page.evaluate(async()=>{
   const features=Array.from({length:100},(_,i)=>feature({type:'Polygon',coordinates:[square((i%10)/10,Math.floor(i/10)/10,.07)]},{id:i}));
   const source=await addProgressSource('features',[...features,largeLine()]);const layer=source.getLayers().find(l=>l.geometry_type==='polygon');
   progressMap.addLayer({id:'area',source:'features','source-layer':layer.id,type:'fill',paint:{'fill-color':'#2255cc','line-width':0}});
   progressMap.setExtent(new emap.Bounds(-1,-1,2,2));progressMap.render();
  });await settled(page);
  const first=await page.evaluate(()=>progressMap.ctx.render._painter.stats.geometryChunks);
  await page.evaluate(()=>{progressMap.setFilter('area',['>=',['get','id'],30]);progressMap.render();});await settled(page);
  const next=await page.evaluate(()=>progressMap.ctx.render._painter.stats.geometryChunks);
  expect(next.builds).toBeGreaterThan(first.builds);expect(next.triangulation.hits).toBeGreaterThan(first.triangulation.hits);
  expect(next.triangulation.bytes).toBeLessThanOrEqual(64*1024**2);
  await dispose(page);
 });
 test(`${renderer}: new coverage and labels arrive while the real pointer gesture is still active`,async({page})=>{
  test.setTimeout(90000);await boot(page,renderer,true);
  await page.evaluate(async()=>{
   const features=[];for(let y=0;y<10;y++)for(let x=0;x<32;x++)features.push(feature({type:'Polygon',coordinates:[square(x,y,.9)]}));
   const source=await addProgressSource('land',[...features,largeLine()]);const layer=source.getLayers().find(l=>l.geometry_type==='polygon');
   progressMap.addLayer({id:'land',source:'land','source-layer':layer.id,type:'fill',paint:{'fill-color':'#22bb66','line-width':0}});
   await addProgressSource('labels',[feature({type:'Point',coordinates:[5,4]},{name:'Old'}),feature({type:'Point',coordinates:[14,4]},{name:'New'})]);
   progressMap.addLayer({id:'labels',source:'labels',type:'circle',symbol:{layout:{'text-field':['get','name'],'text-size':18},paint:{'text-color':'#ff00ff'}}});
   progressMap.setExtent(new emap.Bounds(0,0,10,10));progressMap.render();
  });await settled(page);await expect.poll(()=>page.evaluate(()=>progressMap.ctx.render._labels?.stats.placed??0)).toBeGreaterThan(0);
  const before=await page.evaluate(()=>progressMap.ctx.render._painter.stats.geometryChunks.builds);
  await page.mouse.move(700,520);await page.mouse.down();for(let i=1;i<=20;i++){await page.mouse.move(700-i*25,520);await page.waitForTimeout(16);}
  await expect.poll(()=>page.evaluate(()=>progressMap.ctx.render._painter.stats.geometryChunks.builds),{timeout:30000}).toBeGreaterThan(before);
  await expect.poll(()=>page.evaluate(()=>progressMap.ctx.render._labels.placements.some(l=>l.text==='New')),{timeout:30000}).toBe(true);
  await expect.poll(()=>page.evaluate(()=>progressMap.ctx.render._canvas.style.transform),{timeout:30000}).toBe('');
  expect(await page.evaluate(()=>progressMap.ctx.render._navSnapshotTransform!==null)).toBe(true);
  const green=await pixels(page,'pixel',[14.4,2.4]);expect(green[1]).toBeGreaterThan(130);expect(green[0]).toBeLessThan(80);
  await page.mouse.up();await settled(page);await dispose(page);
 });
 test(`${renderer}: native navigation keeps actual SDF pixel height and point-label offsets at the requested size`,async({page})=>{
  const requests=await boot(page,renderer);
  await page.evaluate(async()=>{
   await addProgressSource('point',[feature({type:'Point',coordinates:[0,0]},{name:'Label'})]);
   progressMap.addLayer({id:'point',source:'point',type:'circle',symbol:{layout:{'text-field':['get','name'],'text-size':24},paint:{'text-color':'#ff00ff','text-halo-width':0}}});
   progressMap.setExtent(new emap.Bounds(-4,-4,4,4));progressMap.render();
  });await expect.poll(()=>page.evaluate(()=>progressMap.ctx.render._labels?.stats.placed??0)).toBe(1);await settled(page);
  const before=await pixels(page,'text'),uploads=await page.evaluate(()=>progressMap.ctx.render._painter.stats.text.textureUploads);
  await page.evaluate(()=>{const r=progressMap.ctx.render;
   Object.defineProperty(r._scheduler,'lastFrameMs',{configurable:true,value:0});
   Object.defineProperty(r._painter,'pollNavigationFrameMs',{configurable:true,value:() => 0});
   r.beginNavigation();
   progressMap.ctx.view._viewport.transform.scale(2,400,300);
   // Small point-only scenes normally redraw even when a native replay is available.
   r._applyFastTransform(r._computeNavDelta());
  });
  await expect.poll(()=>page.evaluate(()=>progressMap.ctx.render._painter.stats.presentation.replays)).toBeGreaterThan(0);
  const after=await pixels(page,'text');expect(after.n).toBeGreaterThan(10);expect(Math.abs(after.height-before.height)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(()=>progressMap.ctx.render._painter.stats.text.textureUploads)).toBe(uploads);
  expect(requests.map(({range}) => range)).toEqual(['0-255']);
  expect(await page.evaluate(()=>progressMap.ctx.render._canvas.style.transform)).toBe('');
  await page.evaluate(()=>progressMap.ctx.render.endNavigation());await settled(page);await dispose(page);
 });
}

for(const renderer of ['webgl2','webgpu'])test(`${renderer}: cached screen strokes reproject correctly during a zoom while replacement work is held`,async({page})=>{
 await boot(page,renderer,true);
 await page.evaluate(async()=>{
  await addProgressSource('stroke',[feature({type:'LineString',coordinates:Array.from({length:100100},(_,i)=>[-5+i/10000,0])})]);
  progressMap.addLayer({id:'stroke',source:'stroke',type:'line',paint:{'line-color':'#2266dd','line-width':6}});
  progressMap.setExtent(new emap.Bounds(-4,-4,4,4));progressMap.render();
 });await settled(page);
 expect(await page.evaluate(()=>progressMap.ctx.render._painter.stats.geometryChunks.screenChunks)).toBeGreaterThan(0);
 await page.evaluate(()=>{
  const r=progressMap.ctx.render,worker=r._painter.chunks.worker,build=worker.build.bind(worker);
  const batch=worker.buildBatch.bind(worker);
  for(const [method,run] of [['build',build],['buildBatch',batch]])worker[method]=(packet,signal)=>new Promise((resolve,reject)=>{window.releaseStroke=()=>{worker.build=build;worker.buildBatch=batch;run(packet,signal).then(resolve,reject);};});
  Object.defineProperty(r._scheduler,'lastFrameMs',{configurable:true,value:0});
  Object.defineProperty(r._painter,'pollNavigationFrameMs',{configurable:true,value:() => 0});
  r.beginNavigation();r.deps.view._viewport.transform.scale(2,400,300);r.deps.view._viewport.transform.translate(50,30);r.updateNavigation();
 });
 await expect.poll(()=>page.evaluate(()=>progressMap.ctx.render._painter.stats.presentation.replays)).toBeGreaterThan(0);
 const blue=await pixels(page,'pixel',[0,0]);expect(blue[2]).toBeGreaterThan(180);expect(blue[0]).toBeLessThan(70);
 await expect.poll(()=>page.evaluate(()=>typeof window.releaseStroke==='function')).toBe(true);
 const held=await pixels(page,'pixel',[0,0]);expect(held).toEqual(blue);
 expect(await page.evaluate(()=>progressMap.ctx.render._canvas.style.transform)).toBe('');
 await page.evaluate(()=>{releaseStroke();progressMap.ctx.render.endNavigation();});await settled(page);await dispose(page);
});


for (const renderer of ['webgl2', 'webgpu']) test(`${renderer}: cold near-view fill uploads omit offscreen storage without changing pixels or source features`, async ({page}) => {
  test.setTimeout(120000);
  await boot(page, renderer);
  await page.evaluate(async () => {
    const polygons=[];
    for(let y=0;y<150;y++)for(let x=0;x<150;x++)polygons.push([square(x,y,.8),square(x+.2,y+.2,.2)]);
    await addProgressSource('storage',[feature({type:'MultiPolygon',coordinates:polygons})]);
    progressMap.addLayer({id:'storage',source:'storage',type:'fill',paint:{'fill-color':'#2255cc','fill-opacity':.6,'line-width':0}});
    progressMap.setExtent(new emap.Bounds(70,70,80,80));progressMap.render();
  });
  await settled(page);
  const clipped=await pixels(page);
  const small=await page.evaluate(()=>progressMap.ctx.render._painter.stats);
  expect(small.geometryChunks.uploadCulledBytes).toBeGreaterThan(1024*1024);
  await page.evaluate(()=>{
    const p=progressMap.ctx.render._painter,c=p.chunks;
    window.originalStorageRequest=c.request.bind(c);
    c.request=(input,owner)=>originalStorageRequest({...input,storageBounds:undefined},owner);
    p.clearGeometryCache({sourceId:'storage'});progressMap.render();
  });
  await settled(page);
  expect(await pixels(page)).toEqual(clipped);
  expect((await page.evaluate(()=>progressMap.ctx.render._painter.stats)).liveBufferBytes).toBeGreaterThan(small.liveBufferBytes*5);
  await page.evaluate(()=>{
    const p=progressMap.ctx.render._painter;p.chunks.request=originalStorageRequest;
    p.clearGeometryCache({sourceId:'storage'});
    progressMap.setExtent(new emap.Bounds(120,120,130,130));progressMap.render();
  });
  await settled(page);
  expect((await pixels(page,'pixel',[125.6,125.6]))[2]).toBeGreaterThan(180);
  expect(await page.evaluate(()=>progressMap.getSource('storage').getLayers()[0].shapes.length)).toBe(1);
  expect((await page.evaluate(()=>progressMap.ctx.render._painter.stats)).liveBufferBytes).toBeLessThan(small.liveBufferBytes*2);
  await dispose(page);
});

for(const renderer of ['webgl2','webgpu'])test(`${renderer}: pans within resident source coverage do not regenerate screen geometry`,async({page})=>{
 await boot(page,renderer,true);
 await page.evaluate(async()=>{
  const source=await addProgressSource('stable',[largeLine()]);
  progressMap.addLayer({id:'stable',source:'stable',type:'line',paint:{'line-color':'#2255cc','line-width':2}});
  progressMap.setExtent(new emap.Bounds(-30,-30,30,30));progressMap.render();
 });await settled(page);
 const before=await page.evaluate(()=>progressMap.ctx.render._painter.stats);
 for(const [dx,dy] of [[12,7],[-19.25,3.5],[7.25,-10.5]]){
  await page.evaluate(([dx,dy])=>{progressMap.ctx.view._viewport.transform.translate(dx,dy);progressMap.render();},[dx,dy]);await settled(page);
 }
 const after=await page.evaluate(()=>progressMap.ctx.render._painter.stats);
 expect(after.geometryChunks.builds).toBe(before.geometryChunks.builds);
 expect(after.uploads).toBe(before.uploads);
 await dispose(page);
});


for (const renderer of ['webgl2','webgpu']) test(`${renderer}: odd uint16 fill uploads and nonzero indexed ranges match uint32 pixels`,async({page})=>{
 await boot(page,renderer);await settled(page);
 await page.evaluate(()=>{
  progressMap.setExtent(new emap.Bounds(0,0,10,10));progressMap.render();
  window.drawIndexProbe=(bits,ranged)=>{
   const gpu=progressMap.ctx.render._painter.gpu;
   const vertices=Float32Array.from([2,2,0,0,8,2,0,0,2,8,0,0,8,8,0,0]);
   const Type=bits===16?Uint16Array:Uint32Array;
   const mesh=gpu.createMesh({kind:'fill',vertices,indices:Type.from(ranged?[0,1,2,2,1,3]:[2,1,3]),count:ranged?6:3});
   gpu.begin(progressMap.getTransform());
   gpu.drawMesh(mesh,{color:[.9,.1,.3,.65]},undefined,ranged?[{firstIndex:3,indexCount:3}]:undefined);
   gpu.end();gpu.destroyMesh(mesh);
  };
 });
 await settled(page);
 await page.evaluate(()=>drawIndexProbe(32,false));const reference=await pixels(page);
 await page.evaluate(()=>drawIndexProbe(16,false));expect(await pixels(page)).toEqual(reference);
 await page.evaluate(()=>drawIndexProbe(16,true));expect(await pixels(page)).toEqual(reference);
 await page.evaluate(()=>drawIndexProbe(32,true));expect(await pixels(page)).toEqual(reference);
 await dispose(page);
});


for (const renderer of ['webgl2', 'webgpu']) for (const kind of ['fill', 'path', 'polygon']) {
 test(`${renderer}: ${kind} membership handoff never blanks or doubles existing pixels while a replacement is held`, async ({page}) => {
  test.setTimeout(90000); await boot(page,renderer,true);
  await page.evaluate(async kind => {
   const features=[1.05,1.1,1.15].map((x,id)=>feature({type:'Polygon',coordinates:[square(x,1.1,.035)]},{id}));
   const source=await addProgressSource('handoff',[...features,largeLine()]);
   const layer=source.getLayers().find(l=>l.geometry_type==='polygon');
   progressMap.addLayer({id:'handoff',source:'handoff','source-layer':layer.id,type:kind==='path'?'line':'fill',paint:kind!=='path'?{'fill-color':'#0000ff','fill-opacity':.5,'line-width':kind==='polygon'?6:0,'line-color':'#00aa0080'}:{'line-color':'#0000ff80','line-width':6}});
   const c=progressMap.ctx.render._painter.chunks;
   window.handoffSelection=[0,1];window.handoffRequest=c.request.bind(c);
   c.request=(input,owner)=>handoffRequest(owner.id==='handoff'?{...input,ids:Uint32Array.from(handoffSelection)}:input,owner);
   window.holdHandoff=()=>{
    const worker=c.worker,build=worker.build.bind(worker),batch=worker.buildBatch.bind(worker);
    window.releaseHandoff=undefined;
    for(const [method,run] of [['build',build],['buildBatch',batch]])worker[method]=(packet,signal)=>new Promise((resolve,reject)=>{
     window.releaseHandoff=()=>{worker.build=build;worker.buildBatch=batch;run(packet,signal).then(resolve,reject);};
     signal?.addEventListener('abort',()=>reject(signal.reason),{once:true});
    });
   };
   progressMap.setExtent(new emap.Bounds(.8,.8,1.4,1.4));progressMap.render();
  },kind);
  await settled(page);
  const at=kind!=='path'?[1.1175,1.1175]:[1.1175,1.1];
  const before=await pixels(page,'pixel',at);
  expect(before[2]).toBe(255);expect(before[0]).toBeGreaterThan(120);expect(before[0]).toBeLessThan(135);
  const count=await page.evaluate(()=>[...progressMap.ctx.render._painter.chunks.requests.values()][0].entries.length);
  expect(count).toBe(1);
  await page.evaluate(()=>{
   holdHandoff();handoffSelection=[1,2];
   const t=progressMap.ctx.view._viewport.transform;t.translate(6,3);t.scale(1.02,400,300);progressMap.render();
  });
  await expect.poll(()=>page.evaluate(()=>typeof releaseHandoff==='function')).toBe(true);
  await page.evaluate(()=>progressMap.render());
  expect(await page.evaluate(()=>progressMap.ctx.render._painter.frameComplete)).toBe(false);
  expect(await pixels(page,'pixel',at)).toEqual(before);
  await page.evaluate(()=>{const p=progressMap.ctx.render._painter;const t=progressMap.getTransform();t.translate(3,2);Object.assign(progressMap.ctx.view._viewport.transform,t);p.renderNavigation(t);});
  expect(await pixels(page,'pixel',at)).toEqual(before);
  await page.evaluate(()=>releaseHandoff());await settled(page);
  expect(await pixels(page,'pixel',at)).toEqual(before);
  await page.evaluate(()=>{progressMap.ctx.render._painter.chunks.request=handoffRequest;holdHandoff();progressMap.setFilter('handoff',['==',['get','id'],2]);progressMap.render();});
  await expect.poll(()=>page.evaluate(()=>typeof releaseHandoff==='function')).toBe(true);
  expect(await pixels(page,'pixel',at)).toEqual([255,255,255,255]);
  await page.evaluate(()=>releaseHandoff());await settled(page);
  expect(await pixels(page,'pixel',at)).toEqual([255,255,255,255]);
  await dispose(page);
 });
}


for (const renderer of ['webgl2', 'webgpu']) test(`${renderer}: polygon fill and outline become visible together`, async ({page}) => {
  test.setTimeout(90000);
  await boot(page, renderer, true);
  await page.evaluate(async () => {
    const cache=progressMap.ctx.render._painter.chunks;
    const next=cache.nextQueued.bind(cache);
    cache.nextQueued=()=>{
      for(const request of cache.current()) if(request.input.kind==='fill') {
        const entry=cache.queued(request); if(entry) return {request,entry};
      }
      return next();
    };
    const wait=new Promise(resolve=>{window.releasePolygonStroke=resolve;});
    const build=cache.worker.build.bind(cache.worker),batch=cache.worker.buildBatch.bind(cache.worker);
    const hold=async packets=>{if(packets.some(p=>p.kind==='path')) {window.polygonStrokeHeld=true;await wait;}};
    cache.worker.build=async(p,signal)=>{await hold([p]);return build(p,signal);};
    cache.worker.buildBatch=async(p,signal)=>{await hold(p);return batch(p,signal);};
    const source=await addProgressSource('paired',[feature({type:'Polygon',coordinates:[square(-2,-2,4),square(-.5,-.5,1)]}),largeLine()]);
    const layer=source.getLayers().find(l=>l.geometry_type==='polygon');
    progressMap.addLayer({id:'paired',source:'paired','source-layer':layer.id,type:'fill',paint:{'fill-color':'#22bb66','fill-opacity':.6,'line-color':'#2255cc','line-width':6}});
    progressMap.setExtent(new emap.Bounds(-4,-4,4,4));progressMap.render();
  });
  await expect.poll(()=>page.evaluate(()=>window.polygonStrokeHeld===true)).toBe(true);
  await expect.poll(()=>page.evaluate(()=>progressMap.ctx.render._painter.stats.presentation.partial)).toBeGreaterThan(0);
  expect(await pixels(page,'pixel',[1,1])).toEqual([255,255,255,255]);
  expect(await page.evaluate(()=>progressMap.ctx.render._painter.frameComplete)).toBe(false);
  await page.evaluate(()=>releasePolygonStroke());await settled(page);
  const filled=await pixels(page,'pixel',[1,1]);expect(filled[1]).toBeGreaterThan(filled[0]);
  const edge=await pixels(page,'pixel',[2,0]);expect(edge[2]).toBeGreaterThan(edge[0]);
  expect(await pixels(page,'pixel',[0,0])).toEqual([255,255,255,255]);
  const final=await pixels(page),before=await page.evaluate(()=>progressMap.ctx.render._painter.stats.uploads);
  await page.evaluate(()=>{progressMap.ctx.render._painter.drawPolygon=undefined;progressMap.render();});await settled(page);
  expect(await pixels(page)).toEqual(final);
  expect(await page.evaluate(()=>progressMap.ctx.render._painter.stats.uploads)).toBe(before);
  await dispose(page);
});


for (const renderer of ['webgl2','webgpu']) test(`${renderer}: complete polygon regions progress while an unrelated fill is held`,async({page})=>{
 await boot(page,renderer,true);
 await page.evaluate(async()=>{
  const cache=progressMap.ctx.render._painter.chunks;cache.batchJobs=1;
  const wait=new Promise(resolve=>{window.releaseRightPolygon=resolve;});
  const build=cache.worker.build.bind(cache.worker);
  cache.worker.build=async(packet,signal)=>{
   if(packet.kind==='fill' && packet.featureIds?.includes(1)) {window.rightPolygonHeld=true;await wait;}
   return build(packet,signal);
  };
  const source=await addProgressSource('regions',[
   feature({type:'Polygon',coordinates:[square(-3,-2,2)]}),
   feature({type:'Polygon',coordinates:[square(3,-2,2)]}),largeLine()]);
  const layer=source.getLayers().find(l=>l.geometry_type==='polygon');
  progressMap.addLayer({id:'regions',source:'regions','source-layer':layer.id,type:'fill',paint:{'fill-color':'#22bb66','fill-opacity':.6,'line-color':'#2255cc','line-width':6}});
  await addProgressSource('independent',[feature({type:'LineString',coordinates:[[-3,2],[5,2]]})]);
  progressMap.addLayer({id:'independent',source:'independent',type:'line',paint:{'line-color':'#ff0000','line-width':6}});
  progressMap.setExtent(new emap.Bounds(-4,-3,6,3));progressMap.render();
 });
 await expect.poll(()=>page.evaluate(()=>window.rightPolygonHeld===true)).toBe(true);
 await expect.poll(async()=>(await pixels(page,'pixel',[-2,-1]))[0]).toBeLessThan(200);
 const leftEdge=await pixels(page,'pixel',[-3,-1]);expect(leftEdge[2]).toBeGreaterThan(leftEdge[0]);
 expect(await pixels(page,'pixel',[4,-1])).toEqual([255,255,255,255]);
 expect(await pixels(page,'pixel',[5,-1])).toEqual([255,255,255,255]);
 expect(await pixels(page,'pixel',[0,2])).toEqual([255,0,0,255]);
 expect(await page.evaluate(()=>progressMap.ctx.render._painter.frameComplete)).toBe(false);
 await page.evaluate(()=>releaseRightPolygon());await settled(page);
 expect((await pixels(page,'pixel',[4,-1]))[0]).toBeLessThan(200);
 await page.evaluate(()=>{progressMap.setPaintProperty('regions','line-width',0);progressMap.render();});await settled(page);
 expect(await page.evaluate(()=>progressMap.ctx.render._painter.polygons.size)).toBe(0);
 await page.evaluate(()=>{progressMap.setPaintProperty('regions','line-width',6);progressMap.setPaintProperty('regions','fill-opacity',0);progressMap.render();});await settled(page);
 expect(await pixels(page,'pixel',[4,-1])).toEqual([255,255,255,255]);
 const outline=await pixels(page,'pixel',[5,-1]);expect(outline[2]).toBeGreaterThan(outline[0]);
 expect(await pixels(page,'pixel',[0,2])).toEqual([255,0,0,255]);
 await dispose(page);
});


for (const renderer of ['webgl2','webgpu']) for (const lineColor of ['#2255cc','#2255cc80'])
 test(`${renderer}: shared polygon edges do not block their ready neighbor (${lineColor})`, async({page})=>{
  await boot(page,renderer,true);
  await page.evaluate(async lineColor=>{
   const cache=progressMap.ctx.render._painter.chunks,next=cache.nextQueued.bind(cache);
   cache.nextQueued=()=>{
    for(const kind of ['path','fill']) for(const request of cache.current()) {
     if(request.input.kind!==kind || (kind==='fill' && !request.input.ids?.includes(0)))continue;
     const entry=cache.queued(request);if(entry)return {request,entry};
    }
    return next();
   };
   cache.batchJobs=1;
   const wait=new Promise(resolve=>{window.releaseSharedFill=resolve;});
   const build=cache.worker.build.bind(cache.worker);
   cache.worker.build=async(packet,signal)=>{
    if(packet.kind==='fill' && packet.featureIds?.includes(1)){window.sharedFillHeld=true;await wait;}
    return build(packet,signal);
   };
   const source=await addProgressSource('shared',[
    feature({type:'Polygon',coordinates:[square(1.05,1.1,.035)]},{id:0,color:'#22bb66'}),
    feature({type:'Polygon',coordinates:[square(1.085,1.1,.035)]},{id:1,color:'#ddbb22'}),largeLine()]);
   const layer=source.getLayers().find(l=>l.geometry_type==='polygon');
   progressMap.addLayer({id:'shared',source:'shared','source-layer':layer.id,type:'fill',paint:{
    'fill-color':['get','color'],
    'fill-opacity':.6,'line-color':lineColor,'line-width':6,
   }});
   progressMap.setExtent(new emap.Bounds(.98,1,1.25,1.24));progressMap.render();
  },lineColor);
  await expect.poll(()=>page.evaluate(()=>window.sharedFillHeld===true)).toBe(true);
  await expect.poll(async()=>(await pixels(page,'pixel',[1.0675,1.1175]))[0]).toBeLessThan(200);
  const edge=await pixels(page,'pixel',[1.05,1.1175]);expect(edge[2]).toBeGreaterThan(edge[0]);
  expect(await pixels(page,'pixel',[1.1025,1.1175])).toEqual([255,255,255,255]);
  expect(await pixels(page,'pixel',[1.12,1.1175])).toEqual([255,255,255,255]);
  expect(await page.evaluate(()=>progressMap.ctx.render._painter.frameComplete)).toBe(false);
  await page.evaluate(()=>releaseSharedFill());await settled(page);
  const final=await pixels(page),uploads=await page.evaluate(()=>progressMap.ctx.render._painter.stats.uploads);
  await page.evaluate(()=>{progressMap.ctx.render._painter.drawPolygon=undefined;progressMap.render();});await settled(page);
  expect(await pixels(page)).toEqual(final);
  expect(await page.evaluate(()=>progressMap.ctx.render._painter.stats.uploads)).toBe(uploads);
  await dispose(page);
 });


for (const renderer of ['webgl2','webgpu']) test(`${renderer}: retained source chunks match exact viewport selection pixels after pan and zoom`, async ({page}) => {
 const stablePixels = async (mode) => {
  if (renderer !== 'webgl2') return pixels(page);
  const hashes = [];
  for (let attempt = 0; attempt < 6; attempt++) {
   const before = await page.evaluate(() => {
    const painter = progressMap.ctx.render._painter;
    const complete = painter.stats.presentation.complete;
    // A cold progressive frame can differ from a later full draw at the same view.
    painter.lastPresentation = null;
    progressMap.render();
    return complete;
   });
   await expect.poll(() => page.evaluate(() => progressMap.ctx.render._painter.stats.presentation.complete)).toBeGreaterThan(before);
   await settled(page);
   const sample = await pixels(page);
   if (hashes.at(-1) === sample.hash) return sample;
   hashes.push(sample.hash);
  }
  throw new Error(`WebGL2 ${mode} pixels did not stabilize after ${hashes.length} full draws: ${hashes.join(', ')}`);
 };
 test.setTimeout(120000); await boot(page, renderer, true);
 await page.evaluate(async () => {
  const features=[];
  for(let y=0;y<100;y++)for(let x=0;x<100;x++)features.push(feature({type:'Polygon',coordinates:[square(x,y,.95),square(x+.2,y+.2,.2)]}));
  const source=await addProgressSource('retained',[...features,largeLine()]);
  const layer=source.getLayers().find(l=>l.geometry_type==='polygon');
  progressMap.addLayer({id:'land',source:'retained','source-layer':layer.id,type:'fill',paint:{'fill-color':'#22bb66','fill-opacity':.55,'line-color':'#2255cc80','line-width':2}});
  progressMap.setExtent(new emap.Bounds(5,5,25,25)); progressMap.render();
 }); await settled(page);
 for (const bounds of [[5,5,25,25],[10,10,15,15],[10.3,10.2,15.3,15.2]]) {
  await page.evaluate(bounds=>{const p=progressMap.ctx.render._painter;p.retainedVectorChunks=true;progressMap.setExtent(new emap.Bounds(...bounds));progressMap.render();},bounds);await settled(page);
  const retained = await stablePixels('retained');
  await page.evaluate(()=>{const p=progressMap.ctx.render._painter;p.retainedVectorChunks=false;progressMap.render();});await settled(page);
  expect(await stablePixels('exact')).toEqual(retained);
 }
 await dispose(page);
});

for (const renderer of ['webgl2', 'webgpu']) {
  test(`${renderer}: deleting a polygon keeps its neighbours visible until the replacement is ready`, async ({page}) => {
    await boot(page, renderer);
    await page.evaluate(async () => {
      const polygon = (x, size, color, parcelId) => feature({type: 'Polygon', coordinates: [square(x, -1, size)]}, {color, parcelId});
      await addProgressSource('under', [polygon(-3, 2)]);
      const source = await addProgressSource('parcels', [polygon(-3, 2, '#aa44cc', 'retired'), polygon(1, 2, '#2255cc', 'survivor'), largeLine()]);
      const native = source.getLayers().find(layer => layer.geometry_type === 'polygon');
      window.parcelRef = {source: 'parcels', layer: native.id, id: 0};
      window.parcelIds = () => native.data.getRecords().map(record => record.parcelId);
      for (const [id, color] of [['under', '#bb2222'], ['parcels', ['get', 'color']]]) {
        progressMap.addLayer({id, source: id, type: 'fill', 'source-layer': id === 'parcels' ? native.id : undefined,
          paint: {'fill-color': color, 'fill-opacity': 1, 'line-width': 0}});
      }
      progressMap.setExtent(new emap.Bounds(-4, -3, 4, 3));
      progressMap.render();
    });
    await settled(page);
    const target = [-2, 0], neighbour = [2, 0];
    const blue = await pixels(page, 'pixel', neighbour);
    expect(blue[2]).toBeGreaterThan(blue[0] + 60);
    const purple = await pixels(page, 'pixel', target);
    expect(purple[0]).toBeGreaterThan(purple[1] + 50);
    expect(purple[2]).toBeGreaterThan(purple[1] + 70);
    await page.evaluate(() => {
      const worker = progressMap.ctx.render._painter.chunks.worker;
      let gate;
      window.holdDelete = () => { gate = new Promise(resolve => { window.releaseDelete = resolve; }); };
      holdDelete();
      for (const method of ['build', 'buildBatch']) {
        const original = worker[method].bind(worker);
        worker[method] = async (...args) => {
          await gate;
          if (window.rejectDelete) throw new Error('Synthetic delete worker failure');
          return original(...args);
        };
      }
      progressMap.select([parcelRef]);
      if (!progressMap.deleteSelected()) throw new Error('Delete rejected');
      progressMap.render();
    });
    expect(await page.evaluate(() => progressMap.getSelection())).toEqual([]);
    expect(await page.evaluate(() => progressMap.ctx.render._painter.frameComplete)).toBe(false);
    expect(await pixels(page, 'pixel', neighbour)).toEqual(blue);
    await page.evaluate(() => {
      // Re-enter history before any worker is allowed to finish.
      progressMap.undo(); progressMap.render();
      progressMap.redo(); progressMap.render();
      releaseDelete();
    });
    await settled(page);
    expect(await page.evaluate(() => parcelIds())).toEqual(['survivor']);
    const red = await pixels(page, 'pixel', target);
    expect(red[0]).toBeGreaterThan(red[2] + 60);
    expect(await pixels(page, 'pixel', neighbour)).toEqual(blue);
    for (const [action, expected] of [['undo', purple], ['redo', red]]) {
      await page.evaluate(action => progressMap[action](), action);
      await settled(page);
      expect(await page.evaluate(() => parcelIds())).toEqual(action === 'undo' ? ['retired', 'survivor'] : ['survivor']);
      expect(await pixels(page, 'pixel', target)).toEqual(expected);
      expect(await pixels(page, 'pixel', neighbour)).toEqual(blue);
    }
    for (const change of ['stall', 'style', 'camera', 'failure']) {
      await page.evaluate(() => progressMap.undo());
      await settled(page);
      await page.evaluate(change => {
        holdDelete(); progressMap.redo(); progressMap.render();
        if (change === 'style') progressMap.setPaintProperty('under', 'fill-color', '#22bb22');
        if (change === 'camera') progressMap.setExtent(new emap.Bounds(-4.5, -3, 3.5, 3));
        if (change === 'failure') { window.rejectDelete = true; releaseDelete(); }
        if (change === 'style' || change === 'camera') {
          progressMap.render();
          if (progressMap.ctx.render._painter.frameRetained) throw new Error('Stale view retained');
        }
      }, change);
      if (change === 'style') {
        const green = await pixels(page, 'pixel', target);
        expect(green[1]).toBeGreaterThan(green[0] + 60);
      } else {
        await expect.poll(() => pixels(page, 'pixel', target), {timeout: 2500}).toEqual(red);
      }
      expect(await page.evaluate(() => progressMap.ctx.render._painter.frameComplete)).toBe(false);
      if (change === 'failure') {
        const errors = await page.evaluate(() => progressErrors.splice(0));
        expect(errors.length).toBeGreaterThan(0);
        expect(errors.every(message => message.includes('Synthetic delete worker failure'))).toBe(true);
      }
      await page.evaluate(change => {
        window.rejectDelete = false; releaseDelete();
        if (change === 'failure') { progressMap.undo(); progressMap.redo(); }
        progressMap.setPaintProperty('under', 'fill-color', '#bb2222');
        progressMap.setExtent(new emap.Bounds(-4, -3, 4, 3));
      }, change);
      await settled(page);
      expect(await pixels(page, 'pixel', neighbour)).toEqual(blue);
    }
    await page.evaluate(() => {
      progressMap.select([parcelRef, {source: 'under', layer: progressMap.getSource('under').getLayers()[0].id, id: 0}]);
      if (!progressMap.deleteSelected()) throw new Error('Final delete rejected');
    });
    await settled(page);
    expect(await pixels(page, 'pixel', target)).toEqual([255,255,255,255]);
    expect(await pixels(page, 'pixel', neighbour)).toEqual([255,255,255,255]);
    await dispose(page);
  });
}
