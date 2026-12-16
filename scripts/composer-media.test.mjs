import test from "node:test";
import assert from "node:assert/strict";
import { ImageCache, ThumbnailQueue, imageIdentity, stripPosition, stripWindow, GAP, STRIDE } from "../src/lib/composer-media.ts";
import { indexGallery, mediaScope } from "../src/lib/composer-image-index.ts";
import { groupActivity } from "../src/lib/composer-images.ts";

const view = id => ({ role: "image", id: String(id), text: "Viewed image", images: [{path:"shot-"+id+".png"}] });
const command = id => ({role:"command", id:"cmd-"+id, text:"exec"});
const wait = () => new Promise(resolve => setImmediate(resolve));

test("an entire tool run wraps into one image group and one expandable command list", () => {
  const request = {role:"user", text:"Test"};
  const note = {role:"assistant", text:"Here is the result"};
  const event = {role:"event", text:"Context compacted"};
  const rows = [request,command(1),view(1),view(2),command(2),view(3),{...view(4),text:"Generated image"},
    note,view(5),event,view(6)];
  const groups = groupActivity(rows);
  assert.deepEqual(groups.map(g=>g.map(row=>row.text)),[["Test"],["exec","exec"],["Viewed 3 images · Generated image"],
    [note.text],["Viewed image"],[event.text],["Viewed image"]]);
  assert.deepEqual(groups[2][0].images.map(img=>img.path), [1,2,3,4].map(i=>view(i).images[0].path));
  assert.equal(rows[2].images.length,1);
});

test("641 gallery entries mount only the selected viewport and a two-tile buffer", () => {
  const count=641;
  assert.equal(groupActivity(Array.from({length:count},(_,i)=>view(i)))[0][0].images.length,count);
  for (const width of [250,800,1024,1800]) {
    for (const index of [0,1,320,638,640]) {
      const left = Math.min(stripPosition(index,width),count*STRIDE-GAP+28-width);
      const {start,end}=stripWindow(count,left,width);
      assert.ok(start<=index && index<end);
      assert.ok(end-start <= Math.ceil(width/STRIDE)+5);
      const mounted=(end-start)*STRIDE-GAP;
      assert.equal(start*STRIDE + mounted + (count-end)*STRIDE, count*STRIDE-GAP);
    }
  }
});

test("preview joins the thumbnail read, keeps a bounded working set and retries failed requests", async () => {
  const cache=new ImageCache(12,2);
  let reads=0;
  const fetch=async()=>({dataUri:String(++reads).repeat(5)});
  const first=cache.get("one",fetch,true);
  assert.equal(first,cache.get("one",fetch,true));
  await first;
  await cache.get("two",fetch,true);
  assert.equal((await cache.get("one",fetch,true)).dataUri,"11111");
  await cache.get("three",fetch,true);
  await cache.get("two",fetch,true);
  assert.equal(reads,4);
  assert.equal(await cache.get("failed",async()=>{throw Error("gone")},true),null);
  assert.ok(await cache.get("failed",fetch,true));
  const large=async()=>({dataUri:"x".repeat(20)});
  await cache.get("huge",large,true);
  assert.equal((await cache.get("huge",fetch,true)).dataUri,"66666");
});

test("abandoned scrolling skips queued thumbnails and leaves previews unblocked", async () => {
  const queue=new ThumbnailQueue(2);
  const controllers=Array.from({length:641},()=>new AbortController());
  let active=0, peak=0, reads=0;
  const requests=controllers.map(c=>queue.schedule(c.signal,async()=>{
    peak=Math.max(peak,++active);
    reads++;
    await wait();
    active--;
    return {dataUri:"ok"};
  }));
  controllers.slice(2,639).forEach(c=>c.abort());
  await Promise.all(requests);
  assert.equal(peak,2);
  assert.equal(reads,4);
});

test("the index is host and session scoped and can stream without IndexedDB",async()=>{
  const base={cli:"codex",backend:"wsl",distro:"Ubuntu",projectPath:"/demo",sessionId:"session"};
  for(const key of Object.keys(base)) assert.notEqual(mediaScope(base),mediaScope({...base,[key]:"other"}));
  assert.notEqual(imageIdentity({source:[1,2,3],revision:"A"}),imageIdentity({source:[1,2,3],revision:"B"}));
  let cursor=0;
  let latest;
  await indexGallery(mediaScope(base),async token=>{
    assert.equal(token,cursor ? String(cursor) : "");
    const rows=[{...view(cursor),text:"private",output:"private",images:[{path:"a"+cursor+".png",dataUri:"private"}]}];
    cursor++;
    return {rows,reset:cursor===1,complete:cursor===3,cursor:String(cursor)};
  },()=>false,rows=>{ latest=rows; });
  assert.equal(latest.length,3);
  assert.doesNotMatch(JSON.stringify(latest),/private/);
});

test("a late page from an old session cannot change a different pane", async()=>{
  let stale=false;
  await indexGallery("old",async()=>{ stale=true; return {rows:[view(1)],cursor:"old",complete:true}; },
    ()=>stale,()=>assert.fail("published a stale gallery"));
});
