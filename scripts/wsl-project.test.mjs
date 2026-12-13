import test from "node:test";
import assert from "node:assert/strict";
import { fromWslFolderPicker, wslProjectParent } from "../src/lib/wsl-project.ts";

const distro = "Ubuntu-24.04";
const root = "\\\\wsl.localhost\\Ubuntu-24.04";

test("Linux project folders round-trip through the Windows folder picker", () => {
  const path = "/home/alex/My projects";
  const unc = wslProjectParent(distro, path + "/");
  assert.equal(unc, root + "\\home\\alex\\My projects");
  assert.equal(fromWslFolderPicker(distro, unc), path);
  assert.equal(fromWslFolderPicker(distro, "\\\\wsl$\\ubuntu-24.04\\home\\alex"), "/home/alex");
  assert.equal(fromWslFolderPicker(distro, "\\\\?\\UNC\\wsl.localhost\\Ubuntu-24.04\\tmp"), "/tmp");
  assert.equal(fromWslFolderPicker(distro, root), "/");
  assert.equal(wslProjectParent(distro, "/"), root);
});

test("a picker result must belong to the selected WSL distribution", () => {
  for (const path of ["C:\\work", "\\\\wsl$\\Debian\\tmp", "\\\\server\\Ubuntu-24.04", root + "-other"]) {
    assert.equal(fromWslFolderPicker(distro, path), null);
  }
});

test("reject relative paths, traversal and invalid UNC components", () => {
  for (const path of ["", "projects", "~/projects", "/../work", "/a/./b", "/tmp\\other", "/C:/work"]) {
    assert.equal(wslProjectParent(distro, path), "");
  }
  for (const invalid of ["", "..", "a/b", "a\\b"]) {
    assert.equal(wslProjectParent(invalid, "/tmp"), "");
  }
});
