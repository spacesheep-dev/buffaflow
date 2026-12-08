"""The Python module, checked: one golden journal byte for byte, and one run whose host steps are a Python function.

    cd crates && cargo build -p buffaflow-py && python3 buffaflow-py/test.py

The module is cargo's library under another name: --lib <file> says where (default: the debug build).
"""
import importlib.util, json, os, shutil, sys, tempfile

here = os.path.dirname(os.path.abspath(__file__))
ext = "dylib" if sys.platform == "darwin" else "so"
lib = sys.argv[sys.argv.index("--lib") + 1] if "--lib" in sys.argv else os.path.join(here, "..", "target", "debug", f"libbuffaflow_py.{ext}")
assert os.path.exists(lib), f"no {lib}: cargo build -p buffaflow-py"
# Python loads an extension module only from <name>.so: a copy under that name, in a folder of its own.
folder = tempfile.mkdtemp(prefix="buffaflow-py-")
module_file = os.path.join(folder, "buffaflow.so")
shutil.copyfile(lib, module_file)
spec = importlib.util.spec_from_file_location("buffaflow", module_file)
buffaflow = importlib.util.module_from_spec(spec)
spec.loader.exec_module(buffaflow)


def read(path):
    with open(os.path.join(here, "..", "..", "testdata", path), encoding="utf8") as f:
        return f.read()


# 1. A golden: the fixture's journal is the golden file's bytes.
journal = buffaflow.run_fixture_journal("join_any", read("graphs/join_any.json"), read("graphs/join_any.host.json"))
assert journal == read("golden/join_any.jsonl"), "the journal differs from the golden file"
print(f"✓ golden join_any: {len(journal.splitlines()) - 1} entries, byte for byte")

# 2. Host steps in Python: each of the graph's three actions is answered by this function.
seen = []


def step(request):
    req = json.loads(request)
    seen.append(req["step"])
    return json.dumps({"done": {"outputs": {"by": "python", "step": req["step"], "attempt": req["attempt"]}}})


run, status, journal = buffaflow.run_graph(read("graphs/join_any.json"), json.dumps({"n": 1}), "{}", step)
assert status == "done", status
assert sorted(seen) == ["after", "fast", "slow"], seen
entries = [json.loads(line) for line in journal.strip().split("\n")[1:]]
after = next(e for e in entries if e["type"] == "step_done" and e["step"] == "after")
assert after["outputs"] == {"by": "python", "step": "after", "attempt": 1}, after
print(f"✓ host steps in Python: {len(seen)} steps answered, run {status}, {len(entries)} entries")


# 3. What the function raises comes back as the call's exception.
def broken(request):
    raise KeyError("no such tool")


try:
    buffaflow.run_graph(read("graphs/join_any.json"), "{}", "{}", broken)
    raise AssertionError("nothing was raised")
except KeyError as e:
    print(f"✓ a raising step: {type(e).__name__} is raised again")
shutil.rmtree(folder, ignore_errors=True)
