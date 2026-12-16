import test from "node:test";
import assert from "node:assert/strict";
import { inspectDialog } from "../src/lib/composer-dialog.ts";
import { blockingCard, answerForm, formKey, otherOption } from "../src/lib/codex-blocking.ts";
import { idleQueueEditor, canSteer } from "../src/lib/queue-transport.ts";
import { editorText } from "../src/lib/composer-control.ts";

const frame = (...lines) => ({ bottom:true, lines });
const parse = f => inspectDialog(f.lines, "codex");
const question = (selected=1, note=null, page=1, count=1) => frame(
  "Earlier work", "  Question " + page + "/" + count + " (" + count + " unanswered)",
  "  Which approach should we take", "  for this project?", "",
  (selected===1 ? "  › " : "    ") + "1. Fix both (Recommended)  Include the parser",
  "                                and the question card.",
  (selected===2 ? "  › " : "    ") + "2. Review only             Keep the files unchanged.",
  (selected===3 ? "  › " : "    ") + "3. None of the above       Optionally, add details in notes (tab)",
  ...(note===null ? [] : ["", "  › " + note]),
  "",
  (selected ? (note===null ? "  tab to add notes | " : "  tab or esc to clear notes | ") : "  ") +
    "enter to submit " + (count>1 && page===count ? "all" : "answer"),
  ...(count>1 && note===null ? ["  ←/→ to navigate questions"] : []),
  ...(note===null ? ["  esc to interrupt"] : []));
const free = (draft="Type your answer (optional)")=>frame("  Question 2/2 (1 unanswered)",
  "  Vilken färg föredrar du?", "", "  › "+draft, "",
  "  enter to submit all | ⌃p / ⌃n change question | esc to interrupt");
const confirm = (which=1)=>frame("  Submit with unanswered questions?", "  2 unanswered questions", "",
  (which===1 ? "  › " : "    ")+"1. Proceed  Submit with 2 unanswered questions",
  (which===2 ? "  › " : "    ")+"2. Go back  Return to the first unanswered question", "",
  "  Press enter to confirm or esc to go back");
const io = (...frames) => {
  const keys=[];
  return {keys, current:()=>true, pause:async()=>{},
    read:async()=>frames.length>1 ? frames.shift() : frames[0],
    write:async key=>{keys.push(key); return true;}};
};

test("a blocking Codex form is recognized ahead of generic menus, including wrapped descriptions and footer",()=>{
  const f=question();
  const card=parse(f);
  assert.equal(card.kind,"codex-form");
  assert.equal(card.title,"Which approach should we take for this project?");
  assert.equal(card.options[0].label,"Fix both (Recommended)");
  assert.match(card.options[0].description,/parser and the question card/);
  assert.equal(otherOption(card).number,3);
  assert.equal(idleQueueEditor("codex",f),false);
  assert.equal(canSteer("codex",f),false);
  assert.equal(editorText("codex",f),undefined);
  assert.notEqual(inspectDialog(f.lines,"claude").kind,"codex-form");
  const next=question();
  next.lines[1]+=" · auto-resolves in 12s";
  assert.equal(formKey(parse(next)),formKey(card));
  assert.equal(parse(next).countdown,"12s");
});

test("numbered choices use one digit, with no trailing Enter into the next page or main prompt",async()=>{
  for (const f of [question(),question(1,null,1,2),question(1,null,2,2)]) {
    const t=io(f);
    assert.ok(await answerForm(parse(f),{choice:2},t));
    assert.deepEqual(t.keys,["2"]);
  }
  const t=io(question());
  assert.equal(await answerForm(parse(question()),{choice:9},t),false);
  assert.deepEqual(t.keys,[]);
});

test("custom answer verifies Other selection and its note echo before submit",async()=>{
  const text="Use my own layout";
  const t=io(question(),question(3),question(3,text));
  assert.ok(await answerForm(parse(question()),{choice:3,text},t));
  assert.deepEqual(t.keys,["\x1b[B\x1b[B","\x1b[200~"+text+"\x1b[201~","\r"]);
  const note=io(question(),question(1,text));
  assert.ok(await answerForm(parse(question()),{choice:1,text},note));
  assert.deepEqual(note.keys,["\x1b[200~"+text+"\x1b[201~","\r"]);
  const wrong=io(question(),question(3),question(3,"Unrelated"));
  assert.equal(await answerForm(parse(question()),{choice:3,text},wrong),false);
  assert.equal(wrong.keys.includes("\r"),false);
});

test("text-only answers, navigation, and skip respect the visible Codex page",async()=>{
  const custom=io(free(),free("Grön"));
  assert.ok(await answerForm(parse(free()),{text:"Grön"},custom));
  assert.deepEqual(custom.keys,["\x1b[200~Grön\x1b[201~","\r"]);
  for (const [f,action,key] of [[free(),"previous","\x10"],[question(2,null,1,2),"next","\x1b[C"]]) {
    const t=io(f);
    assert.ok(await answerForm(parse(f),action,t));
    assert.deepEqual(t.keys,[key]);
  }
  const skip=io(question(),question(0));
  assert.ok(await answerForm(parse(question()),"skip",skip));
  assert.deepEqual(skip.keys,["\x7f","\r"]);
  const noRedraw=io(question());
  assert.equal(await answerForm(parse(question()),"skip",noRedraw),false);
  assert.deepEqual(noRedraw.keys,["\x7f"]);
});

test("unanswered confirmation cannot silently proceed",async()=>{
  assert.equal(parse(confirm()).kind,"codex-confirm");
  const back=io(confirm(),confirm(2));
  assert.ok(await answerForm(parse(confirm()),{choice:2},back));
  assert.deepEqual(back.keys,["2","\r"]);
  const cancel=io(confirm(),question());
  assert.equal(await answerForm(parse(confirm()),{choice:2},cancel),false);
  assert.deepEqual(cancel.keys,["2"]);
  const submit=io(confirm());
  assert.ok(await answerForm(parse(confirm()),{choice:1},submit));
  assert.deepEqual(submit.keys,["\r"]);
});

test("a scrolled list only allows choices actually visible and carries their correct numbers",async()=>{
  const clipped=frame("Question 1/1", "Select an approach.","",
    "    2. Explore   Look around.", "  › 3. Edit      Update the file.",
    "option 3/7 | tab to add notes | enter to submit answer | esc to interrupt");
  const card=parse(clipped);
  assert.equal(card.total,7);
  const a=io(clipped);
  assert.ok(!await answerForm(card,{choice:1},a));
  assert.ok(await answerForm(card,{choice:3},a));
  assert.deepEqual(a.keys,["3"]);
});

test("stale, remapped, incomplete, untrusted and approval frames cannot receive an answer",async()=>{
  const original=question();
  for (const bad of [frame("Question 1/2"),frame("Do you want to proceed?", "› 1. Yes", "2. No", "Enter to confirm"),
    frame(...original.lines,"────────","› Ask Codex to do anything","────────"),{...original,bottom:false},
    frame(...original.lines.map(s=>s.replace("enter to submit","f9 to submit"))),
    frame(...original.lines.map(s=>s.replace("2. Review","4. Review"))),
    frame(...original.lines.map(s=>s.replace("Fix both","Not the same"))),question(2)]) {
    const t=io(bad);
    assert.equal(await answerForm(parse(original),{choice:1},t),false);
    assert.deepEqual(t.keys,[]);
  }
  assert.equal(blockingCard(["Question 1/1","A sentence in a transcript."]),undefined);
  for (const text of ["", "   ","x\nother","a\u202eb","hello\x1b[201~","a\r", "Add notes"]) {
    const t=io(free());
    assert.equal(await answerForm(parse(free()),{text},t),false);
    assert.equal(t.keys.length,0);
  }
  const stale=io(question(),question(3));
  stale.current=()=>!stale.keys.length;
  assert.equal(await answerForm(parse(question()),{choice:3,text:"Custom"},stale),false);
  assert.deepEqual(stale.keys,["\x1b[B\x1b[B"]);
  const draft=io(free("existing text"));
  assert.equal(await answerForm(parse(free("existing text")),{text:"new text"},draft),false);
  assert.deepEqual(draft.keys,[]);
});

test("blocking answers attach screenshots only to the displayed choice or text question",async()=>{
  const text='View image "/tmp/my screenshot.png"';
  const echo=frame(...question(2,text).lines.flatMap(line=>line.includes(text)
    ? ["  › View image \"/tmp/my screen","    shot.png\""] : [line]));
  const a=io(question(),question(),question(2),echo);
  assert.ok(await answerForm(parse(question()),{choice:2},{...a,attach:async value=>{assert.equal(value,"");return text;}}));
  assert.deepEqual(a.keys,["\x1b[B","\x1b[200~"+text+"\x1b[201~","\r"]);
  const b=io(free(),free(),free(text));
  assert.ok(await answerForm(parse(free()),{text:""},{...b,attach:async()=>text}));
  assert.deepEqual(b.keys,["\x1b[200~"+text+"\x1b[201~","\r"]);
  for(const stale of [question(2),frame("Do you want to proceed?", "› 1. Yes", "2. No", "Enter to confirm"),free()]){
    const c=io(stale);
    assert.ok(!await answerForm(parse(question()),{choice:1},{...c,attach:assert.fail}));
    const d=io(question(),stale);
    assert.ok(!await answerForm(parse(question()),{choice:1},{...d,attach:async()=>text}));
    assert.deepEqual([...c.keys,...d.keys],[]);
  }
});

test("notes and searches cannot accidentally submit a default choice",async()=>{
  const editing=question(2,"A note");
  const search=frame(...editing.lines.map(row=>row.replace("A note","A note\n    reverse-i-search: a")).flatMap(row=>row.split("\n")));
  assert.equal(parse(search).kind,"codex-review");
  const ioSearch=io(search);
  assert.ok(!await answerForm(parse(editing),"accept",ioSearch));
  assert.deepEqual(ioSearch.keys,[]);
  const a=io(question(2,"Add notes"),question(2),question(0));
  assert.ok(await answerForm(parse(question(2,"Add notes")),"skip",a));
  assert.deepEqual(a.keys,["\t","\x7f","\r"]);
  const b=io(editing);
  assert.ok(!await answerForm(parse(editing),"skip",b));
  assert.ok(await answerForm(parse(editing),"accept",b));
  assert.deepEqual(b.keys,["\r"]);
});
