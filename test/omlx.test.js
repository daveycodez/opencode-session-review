import test from "node:test";
import assert from "node:assert/strict";
import { describe, discover } from "../dist/omlx.js";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("levels and limits come from the server for an unknown model", () => {
  const info = describe({id:"new-model", model_type:"vlm", max_context_window:131072,
    max_tokens:8192, reasoning_levels:["off","low","high","high",null,"bad value"]});
  assert.equal(info.context,131072);
  assert.equal(info.output,8192);
  assert.equal(info.image,true);
  assert.deepEqual(info.variants.map(v=>v.id),["off","low","high"]);
  assert.deepEqual(info.variants[1].body.chat_template_kwargs,{enable_thinking:true, reasoning_effort:"low"});
  assert.deepEqual(describe({id:"unknown"}).variants,[]);
});

test("template behavior takes precedence over engine labels", () => {
  function get(config_model_type, reasoning_levels, id="test") {
    return describe({id, model_type:"vlm", config_model_type, reasoning_levels});
  }
  const liquid = get("lfm3",["off","on"]);
  assert.equal(liquid.image,false);
  assert.deepEqual(liquid.variants.map(v=>v.body.chat_template_kwargs),[{enable_thinking:false},{enable_thinking:true}]);
  assert.deepEqual(get("glm5_next",["low","high"]).variants.map(v=>v.id),["low","high","max"]);
  assert.deepEqual(get("minimax_m3_vl",["off","low"],"MiniMax-M3.1-Flash").variants.map(v=>v.id),["low"]);
  assert.deepEqual(get("qwen4_moe",["off","high"]).variants[0].body.chat_template_kwargs,
    {enable_thinking:false, reasoning_effort:"off"});
});

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),"oc-omlx-"));
  const home = process.env.HOME;
  process.env.HOME=dir;
  t.after(async()=>{process.env.HOME=home;await rm(dir,{recursive:true,force:true});});
  const keyFile=join(dir,"omlx-key");
  const baseURL="http://127.0.0.1:8000/v1";
  await mkdir(join(dir,".config/opencode"),{recursive:true});
  return { keyFile, baseURL, config: join(dir,".config/opencode/opencode.json") };
}

test("an invalid or unreadable key never silently enables anonymous discovery", async t => {
  const { keyFile, baseURL, config } = await fixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ models: [] }));
  for (const apiKey of [null, "", false, "inline", "{file:" + keyFile + "}"]) {
    await writeFile(config, JSON.stringify({ providers: { omlx: { settings: { baseURL, apiKey } } } }));
    assert.equal(await discover({ options: {} }), undefined);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("keyless discovery refreshes new downloads without sending credentials", t => checkDiscovery(t, "keyless"));
test("key file discovery still authenticates on refresh", t => checkDiscovery(t, "key file"));

async function checkDiscovery(t, auth) {
  const { keyFile, baseURL, config } = await fixture(t);
  const settings = { baseURL };
  const resolved = { baseURL };
  if (auth === "key file") {
    await writeFile(keyFile, "test-key");
    settings.apiKey = "{file:" + keyFile + "}";
    resolved.apiKey = "test-key";
  }
  await writeFile(config, JSON.stringify({ providers: { omlx: { settings } } }));
  let transform, loads=0, reloads=0;
  const models=[];
  const editor={
    provider:{get:()=>({provider:{settings:resolved}})},
    list:()=>models,update:(_,id,fn)=>fn(models.find(m=>m.id===id)),
  };
  const ctx={options:{},model:{transform:fn=>{transform=fn;return {dispose(){}};},
    reload:async()=>{reloads++;transform(editor);}}};
  const fetch = t.mock.method(globalThis,"fetch",async (url,opts)=>{
    assert.equal(url,baseURL+"/models/status");
    assert.equal(opts.redirect,"error");
    loads++;
    return Response.json({models:["first","hidden",...(loads>1?["new"]:[])].map(id=>({
      id,model_type:"llm",reasoning_levels:["high"],max_context_window:262144,max_tokens:8192
    }))});
  });
  const registration=await discover(ctx);
  const blank=id=>({id,variants:[],limit:{context:200000},capabilities:{input:["text"]}});
  models.push(blank("first"));
  transform(editor);
  assert.equal(models[0].limit.context,262144);
  models.push(blank("new"));
  transform(editor);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(loads,2);
  assert.equal(reloads,1);
  for (const call of fetch.mock.calls) {
    const headers = new Headers(call.arguments[1].headers);
    assert.equal(headers.get("Authorization"), auth === "keyless" ? null : "Bearer test-key");
  }
  resolved.apiKey = "workspace-key";
  models.push(blank("other"));
  transform(editor);
  assert.equal(loads, 2);
  assert.deepEqual(models.pop().variants, []);
  assert.deepEqual(models.map(m=>m.id),["first","new"]);
  assert.deepEqual(models[1].variants.map(v=>v.id),["high"]);
  await registration.dispose();
}
