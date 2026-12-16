import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import { findComposerLinks, linkReferences, replyImagePath, resolveComposerLink } from "../src/lib/composer-links.ts";

const native = { workingDir: "/projects/demo", backend: "native" };
const windows = { workingDir: "C:\\Projects\\demo", backend: "windows" };
const wsl = { workingDir: "\\\\wsl.localhost\\Ubuntu\\home\\user\\demo", backend: "wsl", distro: "Ubuntu" };
const ssh = { ...native, backend: "ssh", serverId: "demo-ssh" };

test("only HTTP(S) uses the browser, including local dev-server previews", () => {
  for (const [raw, url] of [
    ["https://example.org/a?x=3#first", "https://example.org/a?x=3#first"],
    ["HTTP://localhost:5173/demo", "http://localhost:5173/demo"],
    ["localhost:3000", "http://localhost:3000/"],
    ["127.0.0.1:8080/a", "http://127.0.0.1:8080/a"],
    ["[::1]:8000/index.html", "http://[::1]:8000/index.html"],
  ]) assert.deepEqual(resolveComposerLink(raw, native), { kind: "url", url });
});

test("Markdown file targets carry decoded names, line and column coordinates", () => {
  assert.deepEqual(resolveComposerLink("src/My%20file.ts#L25C8", native),
    { kind: "file", filePath: "/projects/demo/src/My file.ts", lineNumber: 25, columnNumber: 8 });
  assert.deepEqual(resolveComposerLink("../other/./widget.tsx:8:16", native),
    { kind: "file", filePath: "/projects/other/widget.tsx", lineNumber: 8, columnNumber: 16 });
  assert.deepEqual(resolveComposerLink("README.md#L5-L15", native),
    { kind: "file", filePath: "/projects/demo/README.md", lineNumber: 5 });
  assert.equal(resolveComposerLink("file:///tmp/render%20result.png", native).filePath, "/tmp/render result.png");
  assert.equal(resolveComposerLink("docs/guide.md#overview", native).filePath, "/projects/demo/docs/guide.md");
});

test("Windows paths survive Markdown URL encoding and WSL routing", () => {
  assert.deepEqual(resolveComposerLink("D:%5Cart%5Cscript.ps1(5,2)", windows),
    { kind: "file", filePath: "D:\\art\\script.ps1", lineNumber: 5, columnNumber: 2 });
  assert.equal(resolveComposerLink("src\\main.ts:10", windows).filePath, "C:\\Projects\\demo\\src\\main.ts");
  assert.equal(resolveComposerLink("file:///D:/temp/output.png", windows).filePath, "D:\\temp\\output.png");
  assert.equal(resolveComposerLink("/mnt/d/test/asset.svg", wsl).filePath, "D:\\test\\asset.svg");
  assert.equal(resolveComposerLink("src/App.tsx", wsl).filePath, wsl.workingDir + "\\src\\App.tsx");
  assert.equal(resolveComposerLink("/tmp/final.png", wsl).filePath, "\\\\wsl.localhost\\Ubuntu\\tmp\\final.png");
  assert.equal(resolveComposerLink("README.md", { ...wsl, workingDir: windows.workingDir }).filePath,
    windows.workingDir + "\\README.md");
});

test("SSH references keep their server even for remote images and /mnt paths", () => {
  assert.deepEqual(resolveComposerLink("src/example.ts#L13", ssh),
    { kind: "file", filePath: "/projects/demo/src/example.ts", lineNumber: 13, serverId: "demo-ssh" });
  assert.deepEqual(resolveComposerLink("/mnt/c/render.png", ssh),
    { kind: "file", filePath: "/mnt/c/render.png", serverId: "demo-ssh" });
  assert.equal(resolveComposerLink("a.md", { ...ssh, serverId: undefined }), undefined);
  assert.equal(resolveComposerLink("C:\\Windows\\file.txt", ssh), undefined);
});

test("unsafe schemes, network shares, credentials, controls and devices are inert", () => {
  for (const href of [
    "javascript:alert(1)", "javascript%3Aalert(1).js", "command:open", "data:text/html,test",
    "vscode://file/home/user/readme.md", "mailto:person@example.com", "ssh://foo/file.ts",
    "//evil.example/x.js", "file://evil.example/x.md", "file:////evil.example/x.md",
    "https://user:pass@evil.example/path", "http://", "https://bad\\example",
    "\\\\host\\share\\demo.ts", "\\\\wsl$\\Other\\etc\\x.md", "C:\\folder\\NUL.txt",
    "foo.md%00.png", "/dev/zero", "../bad\n.md", "foo%ZZ.md", "#section",
  ]) assert.equal(resolveComposerLink(href, wsl), undefined, href);
});

test("plain text spans exclude punctuation and never overlap URL paths", () => {
  const text = "See (https://example.org/path/file.ts), src/demo.ts:12, README.md and localhost:3000.";
  const links = findComposerLinks(text, native);
  assert.deepEqual(links.map(({ start, end }) => text.slice(start, end)),
    ["https://example.org/path/file.ts", "src/demo.ts:12", "README.md", "localhost:3000"]);
  assert.equal(links[1].link.lineNumber, 12);
  assert.deepEqual(findComposerLinks("words and text javascript:thing.ts 3.14", native), []);
});

test("inline code can delimit one path with spaces", () => {
  const file = "src/My view.tsx:22";
  const [ref] = findComposerLinks(file, native, true);
  assert.equal(ref.end, file.length);
  assert.equal(ref.start, 0);
  assert.match(ref.link.filePath, /My view\.tsx$/);
  assert.equal(ref.link.lineNumber,22);
});

test("WebP previews use the resolved local file and never initiate remote reads", () => {
  const preview = (href, target) => replyImagePath(resolveComposerLink(href, target));
  assert.equal(preview("drafts/Team%20A.WEBP?rev=2#top", wsl), wsl.workingDir + "\\drafts\\Team A.WEBP");
  assert.equal(preview("/mnt/d/drafts/home.webp", wsl), "D:\\drafts\\home.webp");
  assert.equal(preview("file:///C:/mockup.webp", windows), "C:\\mockup.webp");
  assert.equal(preview("/tmp/draft.webp", native), "/tmp/draft.webp");
  assert.equal(preview("draft.webp", ssh), undefined);
  for (const href of ["https://example.org/draft.webp", "//server/draft.webp", "file://evil/draft.webp",
    "draft.webp.ts", "draft.gif", "page.html?file=draft.webp", "javascript:alert(1).webp"]) {
    assert.equal(preview(href, wsl), undefined, href);
  }
});

test("Markdown WebP links and image syntax share captions and group only adjacent drafts", () => {
  const render = (text, previews = true) => renderToStaticMarkup(createElement(Markdown, {
    rehypePlugins: [linkReferences(native, previews)], children: text,
  }));
  const drafts = "[Desktop preview](desktop.webp) · ![Mobile preview](mobile.webp)";
  assert.equal(render(drafts), '<p class="mc-drafts"><a href="desktop.webp">Desktop preview</a><a href="mobile.webp">Mobile preview</a></p>');
  assert.equal(render("Academy.webp"), '<p><a href="Academy.webp">Academy.webp</a></p>');
  assert.match(render("![Academy redesign concept](art/academy.webp)"), /<a href="art\/academy.webp">Academy redesign concept<\/a>/);
  assert.match(render(drafts, false), /<\/a> · <a/);
  assert.equal(render("[Try the prototype](https://example.org) · " + drafts),
    '<p class="mc-drafts"><span class="mc-draft-links"><a href="https://example.org">Try the prototype</a></span><a href="desktop.webp">Desktop preview</a><a href="mobile.webp">Mobile preview</a></p>');
  assert.match(render("[Open site](index.html) · [Help](help.md)"), /<\/a> · <a/);
  assert.doesNotMatch(render("See [Desktop](desktop.webp) and [Mobile](mobile.webp)."), /mc-drafts/);
  assert.doesNotMatch(render("~~~\nexample.webp\n~~~"), /<a /);
  assert.equal(render("[![Draft](art.webp)](art.webp)").match(/<a /g)?.length, 1);
});
