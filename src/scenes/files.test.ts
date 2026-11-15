/** Models and skins from strangers are checked before a page sees them. */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Media } from "../core/schema.ts";
const dir = await realpath(await mkdtemp(join(tmpdir(), "cutroom-files-")));
process.env.CUTROOM_HOME = dir;
const { LIMITS, checkModel, checkSkin, listModels, loadScene, loadStyle, resolveProps, sceneAsset, sceneFiles } = await import("./index.ts"), { characterGlb } = await import("./model-fixture.ts");
after(() => rm(dir, { recursive: true, force: true }));
const png = (width: number, height: number) => { const b = Buffer.alloc(33); b.write("\x89PNG\r\n\x1a\n", 0, "latin1"); b.writeUInt32BE(13, 8); b.write("IHDR", 12, "latin1"); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20); return b; };

test("a sound model passes and says what it holds", () => {
  assert.deepEqual(checkModel(characterGlb({ animated: true }), "a.glb"), { triangles: 132, animations: 3 });
});

test("models that reach outside, never end or are too large are refused with advice", () => {
  const bad = (change: (j: any) => void, want: RegExp) => assert.throws(() => checkModel(characterGlb({ change }), "x.glb"), want, String(change));
  for (const uri of ["https://example.com/a.bin", "../../secret.bin", "file:///etc/passwd", "data:text/html;base64,PGI+", "//host/a"]) bad((j) => { j.buffers.push({ byteLength: 4, uri }); }, /points to other files/);
  bad((j) => { j.images = [{ uri: "texture.png" }]; }, /points to other files/);
  bad((j) => { j.extensions = { KHR_hidden: { deep: [{ uri: "http://example.com/x" }] } }; }, /points to other files/);
  bad((j) => { j.extensionsRequired = ["KHR_draco_mesh_compression"]; }, /without compression/);
  bad((j) => { j.nodes[10].children = [0]; }, /circle/);
  bad((j) => { j.nodes[10].children = [10]; }, /circle/);
  bad((j) => { j.accessors[0].count = 1e9; }, /cut short/);
  bad((j) => { delete j.accessors[0].bufferView; j.accessors[0].count = 5e8; }, /too detailed/);
  bad((j) => { j.bufferViews[0].byteLength = 1e8; }, /cut short/);
  bad((j) => { j.scenes[0].nodes.push(...Array.from({ length: LIMITS.meshes + 1 }, () => j.nodes.push({ mesh: 0 }) - 1)); }, /separate meshes/);
  bad((j) => { j.meshes[0].primitives = Array.from({ length: 1400 }, () => j.meshes[0].primitives[0]); j.scenes[0].nodes.push(...Array.from({ length: 3 }, () => j.nodes.push({ mesh: 0 }) - 1)); }, /separate meshes|triangles/);
  bad((j) => { j.nodes = Array.from({ length: LIMITS.nodes + 1 }, () => ({})); }, /objects/);
  bad((j) => { j.images = [{ uri: `data:image/png;base64,${png(20_000, 20_000).toString("base64")}` }]; }, /20000x20000/);
  bad((j) => { j.images = [{ uri: `data:image/png;base64,${Buffer.from("<svg onload=alert(1)>").toString("base64")}` }]; }, /not a PNG/);
  bad((j) => { j.nodes[11].mesh = 9; }, /damaged/);
  bad((j) => { j.meshes = "no"; }, /does not follow/);
  assert.throws(() => checkModel(characterGlb().subarray(0, 900), "x.glb"), /damaged/);
  assert.throws(() => checkModel(Buffer.from("<script>"), "x.gltf"), /not a glTF file/);
});

test("only real skins are taken", () => {
  for (const [w, h] of [[64, 64], [64, 32], [128, 128]] as const) checkSkin(png(w, h), "s");
  for (const [w, h] of [[63, 64], [64, 48], [4096, 4096], [0, 0]] as const) assert.throws(() => checkSkin(png(w, h), "s"), /64x64/);
  assert.throws(() => checkSkin(Buffer.from("hello"), "s"), /not a skin/);
});

test("a model is found by name in the models folder and nowhere else", async () => {
  const models = join(dir, "library", "models"), scene = await loadScene("character-scene"), media = () => ({ kind: "image", path: join(dir, "a.png") }) as Media;
  await mkdir(models, { recursive: true }); await writeFile(join(models, "hero.glb"), characterGlb()); await writeFile(join(dir, "outside.glb"), characterGlb()); await symlink(join(dir, "outside.glb"), join(models, "link.glb"));
  const props = resolveProps(scene, { model: "hero.glb" }), files = await sceneFiles(scene, props, media);
  assert.equal(props.model, "/media/model-hero.glb"); assert.deepEqual(files.images, { "model-hero.glb": join(models, "hero.glb") }); assert.ok((await listModels()).includes("hero.glb"));
  const style = await loadStyle("clean"); assert.equal((await sceneAsset("/media/model-hero.glb", scene, style, files.images))?.type, "model/gltf-binary");
  for (const model of ["../../outside.glb", join(dir, "outside.glb"), "link.glb", "nope.glb", "hero.glb/../../x.glb"]) await assert.rejects(sceneFiles(scene, resolveProps(scene, { model }), media), /There are: hero\.glb/);
  // Overwriting a file with the same name must not show the old pictures.
  await writeFile(join(models, "hero.glb"), characterGlb({ animated: true })); assert.notEqual((await sceneFiles(scene, resolveProps(scene, { model: "hero.glb" }), media)).key, files.key);
});

test("three.js is served to 3D scenes only, and nothing beside it", async () => {
  const style = await loadStyle("clean"), three = await loadScene("title-3d"), flat = await loadScene("title-pop");
  for (const path of ["/three/stage.js", "/three/vendor/three.module.js", "/three/vendor/loaders/GLTFLoader.js"]) { assert.equal((await sceneAsset(path, three, style, {}))?.type, "text/javascript"); assert.equal(await sceneAsset(path, flat, style, {}), undefined); }
  for (const path of ["/three/../page.ts", "/three/..%2flibrary.ts", "/three/vendor/LICENSE", "/three/../../../package.json"]) assert.equal(await sceneAsset(path, three, style, {}), undefined);
});
