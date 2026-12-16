import test from "node:test";
import assert from "node:assert/strict";
import { inspectDialog } from "../src/lib/composer-dialog.ts";
import { answerWithImages, codexCard, questionButtonLabel, questionKey, sendQuestionAction } from "../src/lib/codex-questions.ts";
import { idleQueueEditor, canSteer } from "../src/lib/queue-transport.ts";
import { editorText } from "../src/lib/composer-control.ts";

const frame = (...lines) => ({bottom:true,lines});
const header=["• Processing (2s • esc to interrupt)", "", "• Queued follow-up inputs"];
const queued = frame(...header, "  ? 1 question · 13s", "    shift+← to answer", "",
  "──────────", "» Ask Codex to do anything", "──────────", "gpt-6.3-astra ultra · Context 55% left",
  "← for agents · ? for shortcuts");
const first = (index=0, other="Other")=>frame(...header,"", "  Which changes should I implement?",
  "  Pick the layout that should open by default.", "",
  (index===0?"  ›":"   ")+" 1. Both (Recommended)",
  (index===1?"  ›":"   ")+" 2. Only the changes",
  "       in the current pane", (index===2?"  ›":"   ")+" 3. "+other,"",
  "  enter submit   ^] skip   shift+→ main prompt");
const typed=(value="Type your answer")=>frame(...header,"", "  Pick a color?", "", "  "+value,"",
  "  enter submit   ctrl+] skip", "  shift+→ main prompt");
const io=(...frames)=>{
  const keys=[];
  return {keys,current:()=>true,pause:async()=>{},write:async key=>{keys.push(key);return true},
    read:async()=>frames.length>1 ? frames.shift() : frames[0]};
};
const parse=f=>inspectDialog(f.lines,"codex");

test("the live queued hint opens only the question editor, never submits the main draft",async()=>{
  const card=parse(queued);
  assert.deepEqual(card,{kind:"codex-queued",count:1});
  assert.equal(idleQueueEditor("codex",queued),false);
  assert.equal(canSteer("codex",queued),false);
  assert.equal(editorText("codex",queued),undefined);
  assert.equal(codexCard(["? 1 question","shift+← to answer","› "]),undefined);
  assert.notEqual(inspectDialog(queued.lines,"claude").kind,"codex-queued");
  const a=io(queued);
  assert.equal(await sendQuestionAction(card,"open",a),true);
  assert.deepEqual(a.keys,["\x1b[1;2D"]);
  for(const stale of [frame("› ","? for shortcuts"),{...queued,bottom:false},frame(...queued.lines,"Allow this command? [y/n]")]){
    const b=io(stale);
    assert.equal(await sendQuestionAction(card,"open",b),false);
    assert.deepEqual(b.keys,[]);
  }
});

test("a preset click submits directly after verifying movement and the same live question",async()=>{
  const card=parse(first());
  assert.equal(card.kind,"codex-question");
  assert.equal(card.title,"Which changes should I implement? Pick the layout that should open by default.");
  assert.deepEqual(card.options,["Both (Recommended)","Only the changes in the current pane"]);
  for (const [index,expected] of [[0,["\r"]],[1,["\x1b[B","\r"]]]) {
    const a=io(first(),first(index));
    assert.equal(await sendQuestionAction(card,{index},a),true);
    assert.deepEqual(a.keys,expected);
  }
  for(const wrong of [first(),frame(...first(1).lines.map(s=>s.replace("Both","Unknown"))),queued,
    frame("Do you want to proceed?", "› 1. Yes", "2. No", "Enter to confirm")]){
    const b=io(first(),wrong);
    assert.equal(await sendQuestionAction(card,{index:1},b),false);
    assert.deepEqual(b.keys,["\x1b[B"]);
  }
});

test("typed answers use bracketed paste and a verified echo in either question type",async()=>{
  const text="Use the compact layout";
  for(const [from,to] of [[first(),first(2,text)],[typed(),typed(text)]]){
    const a=io(from,to);
    assert.equal(await sendQuestionAction(parse(from),{text},a),true);
    assert.deepEqual(a.keys,["\x1b[200~"+text+"\x1b[201~","\r"]);
  }
  for(const text of ["", "  ", "x\r", "x\nnow","no\x1b[201~","a\u202eb"]){
    const a=io(first());
    assert.equal(await sendQuestionAction(parse(first()),{text},a),false);
    assert.equal(a.keys.length,0);
  }
  const b=io(first(),first(2,"A different draft"));
  assert.equal(await sendQuestionAction(parse(first()),{text},b),false);
  assert.equal(b.keys.length,1);
});

test("multiple questions use only the displayed previous, next and skip bindings",async()=>{
  const one=frame(...header,"  ↳ queued","", "  1 of 2","", "  First question?", "", "  Type your answer","",
    "  enter submit   ⌃] skip   ⇧→ main prompt","  ⇧← next question");
  const two=frame(...header,"", "  2 of 2","  Second question?","", "  › 1. Other","    2. Other (write an answer)","",
    "  enter submit   ⌃] skip   ⇧→ prev question");
  assert.equal(parse(one).page,1);
  assert.equal(questionButtonLabel(parse(one),""),"Skip");
  assert.equal(questionButtonLabel(parse(two),"   "),"Skip and submit");
  assert.equal(questionButtonLabel(parse(two),"Custom reply"),"Submit");
  assert.deepEqual(parse(two).options,["Other"]);
  for(const [from,action,key] of [[one,"next","\x1b[1;2D"],[two,"previous","\x1b[1;2C"],[two,"skip","\x1d"]]){
    const a=io(from);
    assert.equal(await sendQuestionAction(parse(from),action,a),true);
    assert.deepEqual(a.keys,[key]);
  }
  const b=io(two);
  assert.equal(await sendQuestionAction(parse(two),"next",b),false);
  assert.deepEqual(b.keys,[]);
});

test("clipped or remapped options, an edited answer and PTY replacement cannot authorize input",async()=>{
  for(const change of [line=>line.replace("enter submit","f9 submit"),line=>line.replace("^] skip","^] skip   option 1/5"),
    line=>line.replace("2. Only","4. Only"),line=>line.replace("3. Other","3. …")]){
    const f=frame(...first().lines.map(change));
    assert.equal(parse(f).kind,"codex-review");
  }
  const draft=typed("An unsent answer");
  const a=io(draft);
  assert.equal(await sendQuestionAction(parse(draft),"skip",a),false);
  assert.deepEqual(a.keys,[]);
  const b=io(first(),first(1));
  b.current=()=>!b.keys.length;
  assert.equal(await sendQuestionAction(parse(first()),{index:1},b),false);
  assert.deepEqual(b.keys,["\x1b[B"]);
});

test("pasted screenshots follow only the current answer, including an image alone or a preset", async () => {
  const paths = ["/mnt/c/Users/Test User/AppData/Local/Temp/made/clipboard-1234.png", "/tmp/b.png"];
  const attach = async answer => answerWithImages(answer, paths);
  assert.equal(questionButtonLabel(parse(first()), "", true), "Submit");
  assert.notEqual(questionKey({...parse(first()), count:2}), questionKey({...parse(first()), count:2, page:2}));
  for (const [before, action, label] of [[typed(), {text:""}, ""], [first(), {text:"This layout"}, "This layout "],
    [first(), {index:0}, "Both (Recommended) "]]) {
    const text = label + 'View images "' + paths[0] + '" "' + paths[1] + '"';
    const echo = parse(before).options.length ? first(2,text) : typed(text);
    // Narrow panes can wrap both between words and in the middle of a path.
    const redraw = frame(...echo.lines.flatMap(row => row.includes(paths[0])
      ? row.replace("images ", "images\n       ").replace("Temp/made", "Temp/ma\n       de").split("\n") : [row]));
    const a = io(before,before,redraw);
    assert.ok(await sendQuestionAction(parse(before), action, {...a,attach}));
    assert.deepEqual(a.keys, ["\x1b[200~"+text+"\x1b[201~", "\r"]);
  }
});

test("image replies fail closed on stale questions, file errors and altered or clipped echoes", async () => {
  const before = first();
  const card = parse(before);
  const paths = ["C:\\Temp\\clipboard-1234.png"];
  const action = { text:"Use example A" };
  const attach = async text => answerWithImages(text,paths);
  for (const stale of [queued, typed(), first(1), first(2,"A draft"), {...before, bottom:false}]) {
    const a = io(stale);
    assert.equal(await sendQuestionAction(card, action, {...a,attach:assert.fail}), false);
    assert.deepEqual(a.keys, []);
    const b = io(before,stale);
    assert.equal(await sendQuestionAction(card, action, {...b,attach}), false);
    assert.deepEqual(b.keys, []);
  }
  const c = io(before);
  assert.equal(await sendQuestionAction(card, action, {...c, attach:async()=>undefined}), false);
  assert.deepEqual(c.keys, []);
  const expected = await attach(action.text);
  for (const changed of [expected.replace("1234", "1235"), expected.replace("example", "exam ple"),
    expected.slice(0,-4)+"…",action.text]) {
    const d = io(before,before,first(2,changed));
    assert.equal(await sendQuestionAction(card, action, {...d,attach}), false);
    assert.deepEqual(d.keys, ["\x1b[200~"+expected+"\x1b[201~"]);
  }
  for (const bad of [[], [""], ['a"b'], ["a\nb"], ["a\x1b[201~"]]) {
    assert.throws(() => answerWithImages("OK",bad));
  }
  assert.throws(() => answerWithImages("x".repeat(4096),paths));
});

test("a partial Codex window can select real presets without assuming the Other input is visible",async()=>{
  const clipped=frame(...header,"", "  Choose a layout","", "  › 2. Compact", "       in split panes", "",
    "  enter submit   ⌃] skip", "  option 2/3   ⇧→ main prompt");
  const card=parse(clipped);
  assert.deepEqual(card.window,{first:2,total:3,hasOther:false});
  assert.deepEqual(card.options,["Compact in split panes"]);
  const a=io(clipped);
  assert.ok(!await sendQuestionAction(card,{text:"My own answer"},a));
  assert.ok(!await sendQuestionAction(card,{index:0},{...a,attach:assert.fail}));
  assert.ok(await sendQuestionAction(card,{index:0},a));
  assert.deepEqual(a.keys,["2"]);
  const b=io(clipped);
  assert.ok(await sendQuestionAction(card,"down",b));
  assert.deepEqual(b.keys,["\x1b[B"]);
  const other=frame(...header,"", "  Choose a layout","", "  › 3. Other", "",
    "  enter submit   ⌃] skip", "  option 3/3   ⇧→ main prompt");
  assert.ok(parse(other).window.hasOther);
  const c=io(other,frame(...other.lines.map(s=>s.replace("Other","Custom"))));
  assert.ok(await sendQuestionAction(parse(other),{text:"Custom"},c));
  assert.deepEqual(c.keys,["\x1b[200~Custom\x1b[201~","\r"]);
});

test("a history search and a clipped queued question never accept editor input",async()=>{
  for(const f of [frame(...header,"","  A very long question that fills the terminal"),
    frame(...first(2,"old").lines.flatMap(s=>s.includes("3. old")?[s,"       reverse-i-search: o  enter accept · esc"]: [s]))]){
    assert.equal(parse(f).kind,"codex-review");
    assert.equal(idleQueueEditor("codex",f),false);
    const a=io(f);
    assert.equal(await sendQuestionAction(parse(f),"accept",a),false);
    assert.deepEqual(a.keys,[]);
  }
  assert.equal(codexCard([...header,"A past question","─────","› Ask Codex to do anything","─────"]),undefined);
});
