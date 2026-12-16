import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { chatCommand } from "../src/lib/composer-commands.ts";
import { canAuthenticate, emptyAccess, serverActivity, uniqueRegistration } from "../src/lib/composer-tools.ts";

const probe = readFileSync(new URL("../src-tauri/src/cli_install/inspect_tools.py", import.meta.url), "utf8");

// The real host helper with a fake home. No provider, real settings,
// server process or authentication is involved.
function inspect(t, cli, files) {
  const python = process.platform === "win32" ? "python" : "python3";
  const version = spawnSync(python, ["--version"]);
  if (version.status !== 0) { t.skip("Python unavailable"); return; }
  const harness = [
    "import os,sys,pathlib,tempfile,json",
    "with tempfile.TemporaryDirectory() as tmp:",
    "    os.environ['HOME']=os.environ['USERPROFILE']=tmp",
    "    os.environ.pop('CLAUDE_CONFIG_DIR',None)",
    "    os.environ.pop('CODEX_HOME',None)",
    "    project=pathlib.Path(tmp)/'demo'",
    "    project.mkdir()",
    "    files,script=json.load(sys.stdin)",
    "    for file,body in files.items():",
    "        path=pathlib.Path(tmp)/file",
    "        path.parent.mkdir(parents=True,exist_ok=True)",
    "        path.write_text(body if isinstance(body,str) else json.dumps(body).replace('PROJECT_PATH',json.dumps(str(project))[1:-1]),encoding='utf-8')",
    "    sys.argv.append(str(project))",
    "    exec(script)",
  ].join("\n");
  const child = spawnSync(python, ["-I", "-S", "-c", harness, cli], {
    input: JSON.stringify([files,probe]), encoding:"utf8", windowsHide:true, timeout:8000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.doesNotMatch(child.stdout, /PRIVATE|secret\.example|https:|Bearer|api_key/);
  const summary=JSON.parse(child.stdout.replace(/^__MADE_TOOLS__/,""));
  if (cli === "codex" && summary.issues.some(msg=>msg.includes("Python 3.11"))) {
    t.skip("Python 3.11 unavailable"); return;
  }
  return summary;
}

test("Claude user, project and local scopes stay separate and tool/credential details remain private", t=>{
  const data = inspect(t,"claude",{
    ".claude.json":{api_key:"PRIVATE",mcpServers:{cloud:{type:"http",url:"https://secret.example",headers:{Authorization:"Bearer PRIVATE"}}},
      projects:{PROJECT_PATH:{mcpServers:{here:{command:"PRIVATE"}},disabledMcpServers:["repo"]},elsewhere:{mcpServers:{PRIVATE:{command:"PRIVATE"}}}}},
    "demo/.mcp.json":{mcpServers:{repo:{command:"PRIVATE",env:{token:"PRIVATE"}}}},
    "demo/.claude/settings.local.json":{permissions:{allow:["Bash(PRIVATE)", "Bash(other)"], deny:["Read(PRIVATE)"]}},
    ".claude/settings.json":{hooks:{PostToolUse:[{matcher:"PRIVATE",hooks:[{type:"command",command:"PRIVATE"}]}]}},
  });
  if (!data) return;
  assert.deepEqual(data.servers.map(row=>[row.name,row.scope]),[["cloud","User"],["here","Local"],["repo","Project"]]);
  assert.deepEqual(data.hooks,[{scope:"User",event:"PostToolUse",count:1}]);
  assert.deepEqual(data.rules.map(r=>[r.action,r.decision,r.count]),[["Bash","allow",2],["Read","deny",1]]);
  assert.ok(data.servers[2].disabled);
  assert.ok(canAuthenticate("claude","wsl",data.servers[0],data));
  assert.ok(!canAuthenticate("claude","wsl",data.servers[1],data));
});

test("Codex reads TOML tool restrictions, sandbox and hooks without retaining server arguments", t=>{
  const data=inspect(t,"codex",{
    ".codex/config.toml":'sandbox_mode="workspace-write"\n[mcp_servers.docs]\nurl="https://secret.example"\nenabled_tools=["read","write"]\ndisabled_tools=["write"]\n[mcp_servers.docs.env]\nAPI_KEY="PRIVATE"',
    "demo/.codex/hooks.json":{hooks:{PreToolUse:[{hooks:[{command:"PRIVATE"},{command:"PRIVATE"}]}]}},
  });
  if (!data) return;
  assert.equal(data.hooks[0].count,2);
  assert.equal(data.rules[0].decision,"workspace-write");
  assert.deepEqual(serverActivity(data,[])[0].entries.map(r=>r.state),["Allowed","Disabled"]);
});

test("Antigravity shows workspace hooks and permission summaries and tolerates invalid config", t=>{
  const data=inspect(t,"agy",{
    ".gemini/config/mcp_config.json":{mcpServers:{sample:{serverUrl:"https://secret.example",disabled:true,disabledTools:["write"]}}},
    "demo/.agents/mcp_config.json":"{PRIVATE",
    "demo/.agents/hooks.json":{hooks:{BeforeTool:[{command:"PRIVATE"}]}},
    ".gemini/antigravity-cli/settings.json":{permissions:{ask:["command(PRIVATE)"]}},
  });
  if (!data) return;
  assert.equal(data.hooks[0].scope,"Project");
  assert.equal(data.servers[0].disabled,true);
  assert.equal(data.rules[0].decision,"ask");
  assert.equal(data.issues.length,1);
});

test("observed tools only use public command labels for this conversation and never resolve ambiguous names",()=>{
  const shell={role:"command",action:"command",text:"mcp__wrong__shell"};
  const data=emptyAccess();
  const server={name:"docs",transport:"HTTP",scope:"User",allowed:[],excluded:[],tools:[],disabled:false};
  data.servers.push(server,{...server,scope:"Project"});
  const found=serverActivity(data,[{role:"command",text:"mcp__past__read"},{role:"event",text:"Context cleared"},
    {role:"user",text:"mcp__wrong__read"},shell,{role:"command",text:"mcp__docs__fetch",output:"mcp__wrong__other"}]);
  assert.deepEqual(found.map(r=>r.used),[false,false,true]);
  assert.equal(found[2].scope,"Session");
  assert.equal(found[2].entries[0].name,"fetch");
  assert.ok(!canAuthenticate("codex","windows",server,data));
  data.servers.pop();
  assert.ok(!canAuthenticate("codex","ssh",server,data));
  assert.ok(!canAuthenticate("agy","wsl",server,data));
  assert.ok(uniqueRegistration(server,data));
  assert.ok(!uniqueRegistration({...server,scope:"Session"},data));
  const all={...server,name:"all"};
  assert.ok(!uniqueRegistration(all,{...data,servers:[all]}));
  data.issues.push("Unknown source");
  assert.ok(!uniqueRegistration(server,data));
  assert.ok(!canAuthenticate("claude","wsl",server,data));
});

test("only bare standalone commands open the pane-local access panel",()=>{
  for (const cli of ["codex","claude","agy"]) {
    assert.equal(chatCommand(cli,"/mcp").action,"tools");
    assert.equal(chatCommand(cli,"/hooks").action,"tools");
    assert.equal(chatCommand(cli,"/permissions").action,"permissions");
    assert.equal(chatCommand(cli,"/mcp reconnect demo").action,"live");
    assert.equal(chatCommand(cli,"/hooks",[{name:"hooks"}]),undefined);
  }
  assert.equal(chatCommand("codex","/apps").action,"tools");
  assert.equal(chatCommand("claude","/sandbox").action,"tools");
});
