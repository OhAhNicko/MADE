import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { referenceAt, referenceChoices, insertReference, moveMarks, fileToken } from "../src/lib/composer-references.ts";
import { chatCommand } from "../src/lib/composer-commands.ts";
import { extractRefs } from "../src/lib/knowledge/refs.ts";
import { imageMarker, snapSelection } from "../src/lib/composer-attachments.ts";

const helper = readFileSync(new URL("../src-tauri/src/cli_install/inspect_references.py",import.meta.url),"utf8");
const fixture = [
  "import tempfile,sys,pathlib,os,json",
  "with tempfile.TemporaryDirectory() as tmp:",
  "    home=pathlib.Path(tmp)",
  "    os.environ['USERPROFILE']=os.environ['HOME']=tmp",
  "    os.environ.pop('CODEX_HOME',None)",
  "    os.environ.pop('CLAUDE_CONFIG_DIR',None)",
  "    project=home/'my project'",
  "    project.mkdir()",
  "    files,script=json.load(sys.stdin)",
  "    for name,value in files.items():",
  "        item=home/name",
  "        item.parent.mkdir(parents=True,exist_ok=True)",
  "        item.write_text(value,encoding='utf-8')",
  "    sys.argv.insert(2,str(project))",
  "    exec(script)",
].join("\n");
function discover(t,cli,kind,files) {
  const py = process.platform==="win32"?"python":"python3";
  const result=spawnSync(py,["-I","-S","-c",fixture,cli,kind],{input:JSON.stringify([files,helper]),encoding:"utf8",timeout:8000,windowsHide:true});
  if (result.error?.code==="ENOENT") {t.skip("Python unavailable");return;}
  assert.equal(result.status,0,result.stderr);
  assert.doesNotMatch(result.stdout,/PRIVATE|hidden_skill/);
  return JSON.parse(result.stdout.replace(/^__MADE_REFS__/,"")).entries;
}
const skill = "---\nname: audit-ui\ndescription: Check the layout\n---\nPRIVATE";

test("the pane host discovers scoped skills and the right invocation syntax", t=>{
  const files={
    "my project/.claude/skills/design/SKILL.md":skill,
    ".claude/skills/design/SKILL.md":skill.replace("Check the layout","Shadowed"),
    ".claude/skills/hidden_skill/SKILL.md":"---\nuser-invocable: false\n---\nPRIVATE",
    "my project/.claude/commands/ship.md":"PRIVATE",
    "my project/.agents/skills/design/SKILL.md":skill,
    ".codex/prompts/clean.md":"PRIVATE",
    ".gemini/config/skills/hidden_skill/SKILL.md":"---\ndisable-slash-command: true\n---\nPRIVATE",
    ".gemini/config/plugins/example/skills/chart/SKILL.md":"---\ndescription: Draw\n---\nPRIVATE",
  };
  const claude=discover(t,"claude","skills",files);
  if (!claude) return;
  assert.equal(claude.filter(x=>x.name==="audit-ui").length,1);
  assert.equal(claude.find(x=>x.name==="audit-ui").scope,"Project");
  assert.ok(claude.some(x=>x.token==="/ship"));
  const codex=discover(t,"codex","skills",files);
  assert.ok(codex.some(x=>x.token==="$audit-ui"));
  assert.ok(codex.some(x=>x.token==="/prompts:clean"));
  const agy=discover(t,"agy","skills",files);
  assert.ok(agy.some(x=>x.token==="/audit-ui"));
  assert.ok(agy.some(x=>x.token==="/chart" && x.scope==="Plugin"));
});

test("file discovery is relative, excludes common artifacts and returns names only",t=>{
  const files=discover(t,"codex","files",{
    "my project/src/Home view.tsx":"PRIVATE", "my project/.env":"PRIVATE", "my project/.git/config":"PRIVATE",
    "my project/target/debug/demo":"PRIVATE", "my project/keys/account.key":"PRIVATE",
    "my project/node_modules/large/x":"PRIVATE", "outside":"PRIVATE",
  });
  if (files) assert.deepEqual(files,["src/Home view.tsx"]);
});

test("slash, at and Codex dollar open the intended categories without hijacking prose",()=>{
  for(const [text,tab] of [["fix /","Commands"],["@","Files"],["read @src/page","Files"],["$ui","Skills"]])
    assert.equal(referenceAt(text,text.length,"codex").tab,tab);
  for(const text of ["email@example.org","https://sample.org","/tmp/path","a/b","@file.ts ","$name"])
    assert.equal(referenceAt(text,text.length,"claude"),undefined);
  for(const [cli,text] of [["claude","/skills"],["codex","/mention"],["agy","/plugin"],["claude","/add-dir"]])
    assert.equal(chatCommand(cli,text).action,"references");
});

test("matching keeps an exact command first, respects custom overrides and preserves knowledge references",()=>{
  const cmd=[{name:"statusline",description:"line"},{name:"status",description:"status"}];
  const query=referenceAt("/status",7,"claude");
  assert.equal(referenceChoices(query,cmd,[],[],[])[0].insert,"/status");
  const rows=referenceChoices(query,cmd,[{name:"status",token:"/status",scope:"Project",description:"local"}],[],[]);
  assert.equal(rows[0].kind,"skill");
  const notes=[{ref:"@memory",description:"All memory"}];
  const results=referenceChoices(referenceAt("@mem",4,"claude"),[],[],["memory.md"],notes);
  assert.equal(results[0].kind,"knowledge");
  assert.deepEqual(extractRefs(results[1].insert),[]);
  assert.equal(fileToken("src/My file.ts"),'@"./src/My file.ts"');
});

test("insertion at the caret preserves attachments and selections track later edits",()=>{
  const start="review @vie and "+imageMarker(1);
  const range=referenceAt(start,11,"codex");
  const pick=referenceChoices(range,[],[],["view.ts"],[])[0];
  const {text,mark,caret}=insertReference(start,range,pick);
  assert.equal(text,"review @./view.ts and "+imageMarker(1));
  assert.equal(text.slice(caret),"and "+imageMarker(1));
  const next="Please "+text;
  const shifted=moveMarks(text,next,[mark]);
  assert.equal(shifted[0].from,mark.from+7);
  assert.equal(snapSelection(next,shifted[0].from+1,shifted[0].from+1,1,shifted).start,shifted[0].to);
  assert.deepEqual(moveMarks(next,next.replace("view.ts","form.ts"),shifted),[]);
});
