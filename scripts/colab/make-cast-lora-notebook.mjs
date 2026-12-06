// Builds scripts/colab/chandra-cast-lora.ipynb — trains the cast's likeness LoRAs in one Colab session.
// Run: node scripts/colab/make-cast-lora-notebook.mjs   (regenerate after editing the cells below; do not hand-edit the .ipynb)
// Server side: server/cast/colab.js (export → this notebook → import). The training settings are the worker's own
// (scripts/worker/chandra_worker.py run_lora / clean_lora), so a LoRA trained here is the same as one trained at home.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const md = text => ({ cell_type: 'markdown', metadata: {}, source: text.trim().split('\n').map((l, i, a) => l + (i < a.length - 1 ? '\n' : '')) });
const code = text => ({ cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source: text.trim().split('\n').map((l, i, a) => l + (i < a.length - 1 ? '\n' : '')) });

const SDXL_SHA256 = '31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b';   // F:/Chandra-Studio/INSTALLED.md
const KOHYA_TAG = 'v0.13.1';                                                              // as on fraymus-home

const cells = [
  md(`
# Chandra — the cast's likeness LoRAs (batch)

Trains one small SDXL LoRA per person in the bundle Chandra exported (\`POST /api/cast/colab/export\`), with the same
settings fraymus-home uses: kohya sd-scripts ${KOHYA_TAG}, SDXL base 1.0, UNet only, rank 16, alpha 8, AdamW8bit,
lr 1e-4 cosine, bf16, 1600 steps, 1024 px buckets, the exported captions.

**Before you start:** Runtime → Change runtime type → **A100** (or L4). Put the exported \`cast-lora-….zip\` in
\`MyDrive/chandra-cast/\` and paste its name and SHA-256 (both printed by the export) in step 2.

What goes in: pictures of **fictional** cast members and their captions — no secrets, no real people.
What comes out: \`results/\` in the same Drive folder — one \`.safetensors\` per person, \`results.json\` with every
file's SHA-256, and the batch's \`manifest.json\`. Download that folder, unzip it as \`<batch>/results\` under
\`F:/Claude-Work/cast/colab/\`, and Chandra imports it (\`POST /api/cast/colab/import {batch}\`), checking every hash.
`),
  md('## 1. Drive'),
  code(`
from google.colab import drive
drive.mount('/content/drive')
`),
  md('## 2. The bundle — paste its name and SHA-256 from the export'),
  code(`
import hashlib, json, os, zipfile
BATCH_ZIP = "cast-lora-XXXXXXXXXXXX.zip"   # the name the export printed
EXPECTED_SHA256 = ""                       # zipSha256 from the export
FOLDER = "/content/drive/MyDrive/chandra-cast"
path = os.path.join(FOLDER, BATCH_ZIP)
h = hashlib.sha256()
with open(path, "rb") as f:
    for chunk in iter(lambda: f.read(1 << 20), b""): h.update(chunk)
print("sha256", h.hexdigest())
assert not EXPECTED_SHA256 or h.hexdigest() == EXPECTED_SHA256, "this is not the exported bundle"
zipfile.ZipFile(path).extractall("/content/batch")
BATCH = BATCH_ZIP[:-4]
root = os.path.join("/content/batch", BATCH)
manifest = json.load(open(os.path.join(root, "manifest.json")))
bad = []
for p in manifest["people"]:
    for im in p["images"]:
        got = hashlib.sha256(open(os.path.join(root, im["file"]), "rb").read()).hexdigest()
        if got != im["sha256"]: bad.append(im["file"])
assert not bad, f"pictures changed on the way: {bad[:5]}"
print(len(manifest["people"]), "people:", ", ".join(p["name"] for p in manifest["people"]))
`),
  md('## 3. Install the trainer and SDXL base (in Colab only)'),
  code(`
%%capture
!git clone --depth 1 --branch ${KOHYA_TAG} https://github.com/kohya-ss/sd-scripts /content/sd-scripts
!cd /content/sd-scripts && grep -v -E '^(torch|torchvision|xformers)' requirements.txt > req.txt && pip install -r req.txt bitsandbytes
`),
  code(`
import hashlib
from huggingface_hub import hf_hub_download
ckpt = hf_hub_download("stabilityai/stable-diffusion-xl-base-1.0", "sd_xl_base_1.0.safetensors", local_dir="/content/models")
h = hashlib.sha256()
with open(ckpt, "rb") as f:
    for chunk in iter(lambda: f.read(1 << 24), b""): h.update(chunk)
assert h.hexdigest() == "${SDXL_SHA256}", "SDXL base does not match the published hash"
print("SDXL base ok")
`),
  md('## 4. Train each person (≈ 8–15 min each on an A100)'),
  code(`
import shutil, subprocess, time, re
T = manifest["train"]
OUT = os.path.join(FOLDER, BATCH, "results"); os.makedirs(OUT, exist_ok=True)
shutil.copyfile(os.path.join(root, "manifest.json"), os.path.join(OUT, "manifest.json"))
results_path = os.path.join(OUT, "results.json")
results = json.load(open(results_path)) if os.path.exists(results_path) else {"batch": BATCH, "people": []}
done = {r["token"] for r in results["people"]}
for p in manifest["people"]:
    tok = p["token"]
    if tok in done: print("already trained:", p["name"]); continue
    work = f"/content/work/{tok}"; data = f"{work}/data/{T['repeats']}_{tok}"
    os.makedirs(data, exist_ok=True); os.makedirs(f"{work}/model", exist_ok=True)
    for im in p["images"]:
        src = os.path.join(root, im["file"]); shutil.copyfile(src, os.path.join(data, os.path.basename(src)))
        cap = im["caption"] if tok in im["caption"] else f"{tok}, {im['caption']}"
        open(os.path.join(data, os.path.basename(src)[:-4] + ".txt"), "w", encoding="utf-8").write(cap[:500])
    cmd = ["accelerate", "launch", "--num_cpu_threads_per_process", "1", "sdxl_train_network.py",
           "--pretrained_model_name_or_path", ckpt, "--train_data_dir", f"{work}/data", "--output_dir", f"{work}/model", "--output_name", tok,
           "--caption_extension", ".txt", "--resolution", f"{T['resolution']},{T['resolution']}", "--enable_bucket",
           "--min_bucket_reso", "512", "--max_bucket_reso", "1536", "--bucket_no_upscale",
           "--network_module", "networks.lora", "--network_dim", str(T["rank"]), "--network_alpha", str(T["alpha"]),
           "--network_train_unet_only", "--cache_latents", "--cache_text_encoder_outputs", "--gradient_checkpointing",
           "--optimizer_type", "AdamW8bit", "--learning_rate", str(T["lr"]), "--lr_scheduler", "cosine", "--lr_warmup_steps", str(max(10, T["steps"] // 20)),
           "--mixed_precision", "bf16", "--save_precision", "fp16", "--train_batch_size", "1", "--max_train_steps", str(T["steps"]),
           "--sdpa", "--save_model_as", "safetensors", "--seed", str(T["seed"]), "--max_data_loader_n_workers", "0", "--min_snr_gamma", "5"]
    t0 = time.time(); losses = []
    proc = subprocess.Popen(cmd, cwd="/content/sd-scripts", stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env={**os.environ, "PYTHONIOENCODING": "utf-8"})
    for line in proc.stdout:
        m = re.search(r"avr_loss=([0-9.]+)", line)
        if m: losses.append(float(m.group(1)))
    if proc.wait() != 0 or not os.path.exists(f"{work}/model/{tok}.safetensors"):
        print("FAILED:", p["name"], "— see the cell output above"); continue
    shutil.copyfile(f"{work}/model/{tok}.safetensors", os.path.join(OUT, f"{tok}.safetensors"))
    sha = hashlib.sha256(open(os.path.join(OUT, f"{tok}.safetensors"), "rb").read()).hexdigest()
    results["people"].append({"token": tok, "name": p["name"], "file": f"{tok}.safetensors", "sha256": sha, "steps": T["steps"], "pictures": len(p["images"]),
                              "trainSeconds": round(time.time() - t0), "finalLoss": losses[-1] if losses else None, "trainedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
    json.dump(results, open(results_path, "w"), indent=1)    # saved after every person: a session that ends keeps what is done
    print(f"{p['name']}: {round(time.time() - t0)} s, loss {losses[-1] if losses else '?'}")
print(len(results["people"]), "of", len(manifest["people"]), "trained →", OUT)
`),
  md(`
## 5. Bring it home

Download \`MyDrive/chandra-cast/<batch>/results\`, unzip it so the files sit in
\`F:/Claude-Work/cast/colab/<batch>/results/\`, then ask Chandra to import it (or \`POST /api/cast/colab/import
{"batch": "<batch>"}\`). Re-running step 4 after a session ends trains only the people not yet in \`results.json\`.
`),
];

const nb = { cells, metadata: { accelerator: 'GPU', colab: { gpuType: 'A100', provenance: [] }, kernelspec: { display_name: 'Python 3', name: 'python3' }, language_info: { name: 'python' } }, nbformat: 4, nbformat_minor: 0 };
const here = dirname(fileURLToPath(import.meta.url));
writeFileSync(join(here, 'chandra-cast-lora.ipynb'), JSON.stringify(nb, null, 1));
console.log('wrote', join(here, 'chandra-cast-lora.ipynb'), cells.length, 'cells');
