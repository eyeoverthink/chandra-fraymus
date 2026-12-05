"""Check for the worker's cancel route (run by test/worker-cancel.test.js): a running job whose process sleeps is killed,
and the job ends as an error that says it was cancelled."""
import importlib.util, os, subprocess, sys, tempfile, time, types, threading
here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("w", os.path.join(here, "chandra_worker.py")); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
d = tempfile.mkdtemp()
tok = os.path.join(d, "t.txt"); open(tok, "w").write("x" * 32)
a = types.SimpleNamespace(name="t", work_dir=d, token_file=tok, launcher=None, shim_dir=None, comfy_url="http://127.0.0.1:9", gpu_lock="")
wk = w.Worker(a)
proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(600)"])
j = {"id": "job-abc", "kind": "lora", "state": "running", "stage": "training", "progress": 0.1, "error": None, "files": [], "receipt": None, "digest": "d", "createdAt": time.time(), "seconds": None, "proc": proc}
wk.jobs["job-abc"] = j
code, obj = wk.cancel("job-abc")
assert code == 202 and obj["stage"] == "cancelling", (code, obj)
proc.wait(timeout=10)
assert proc.returncode is not None
# a job that ends after a cancel reports it
def boom(job): raise RuntimeError("killed")
wk.run_lora = boom
j2 = {**j, "id": "job-def", "nonce": "n" * 16, "kind": "lora", "cancelled": True, "lines": {}}
os.makedirs(os.path.join(d, "job-def", "out"))
wk.run(j2)
assert j2["state"] == "error" and j2["error"] == "cancelled by the hub", j2["error"]
assert wk.cancel("nope")[0] == 404
j3 = {**j, "id": "job-ghi", "state": "done"}; wk.jobs["job-ghi"] = j3
assert wk.cancel("job-ghi")[0] == 409
# a ComfyUI poll that times out is asked again; only a long silence fails
import socket as _s
def slow(*a, **k): raise _s.timeout("timed out")
real = w.http_json; w.http_json = slow
assert wk.comfy_history("p1") is None
w.COMFY_SILENCE_S = 0; wk._comfy_quiet_since = time.time() - 5
try:
    wk.comfy_history("p1"); raise AssertionError("a long silence must fail")
except RuntimeError as e:
    assert "has not answered" in str(e)
w.http_json = real
print("CANCEL OK")
