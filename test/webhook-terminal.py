"""Drive a disposable loopback fixture with a real PTY. Never use a user's home."""
import json
import os
from pathlib import Path
import pty
import re
import select
import subprocess
import sys
import tempfile
import time

case = json.load(sys.stdin)
home = Path(case["home"]).resolve()
assert home.parent == Path(tempfile.gettempdir()).resolve()
assert home.name.startswith("concord-webhook-")
assert home / "project" == Path.cwd().resolve()
assert re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", case["base"])
assert case["args"][0] in ("webhook-setup", "webhook-local")
assert re.fullmatch(r"mem_[0-9a-f]{12}", case["args"][1])
module = Path(__file__).resolve().parents[1] / "scripts" / "connect.mjs"
program = """
const {run} = await import(process.argv[1]);
const [home, base, ...args] = process.argv.slice(2);
try {
 const out=await run(args,process.env,home,base,process.stdin);
 console.log(JSON.stringify({state:out.state,mode:out.mode,submitted:!!out.id}));
} catch (e) {
 console.log(JSON.stringify({failed:true}));
 process.exitCode=1;
}
"""
master, slave = pty.openpty()
client = subprocess.Popen(
    [case["node"], "--input-type=module", "-e", program, module.as_uri(), str(home), case["base"], *case["args"]],
    stdin=slave, stdout=slave, stderr=slave,
    env={"PATH": os.environ["PATH"], "HOME": str(home), "LANG": "en_US.UTF-8",
         "CONCORD_NETWORK_AUTO": "0", "CONCORD_AUTO_UPDATE": "0"},
)
os.close(slave)
transcript = bytearray()
answers = list(case["answers"])
confirmations = 0
try:
    deadline = time.monotonic() + 18
    cursor = 0
    while time.monotonic() < deadline:
        if not select.select([master], [], [], 0.25)[0]:
            if client.poll() is not None:
                break
            continue
        try:
            chunk = os.read(master, 32768)
        except OSError:
            break
        if not chunk:
            break
        transcript += chunk
        if transcript[cursor:].endswith(b"(hidden): "):
            if not answers:
                raise RuntimeError("unexpected terminal prompt")
            answer = answers.pop(0)
            if answer is None:
                match = re.search(rb"type ([0-9a-f]{8}) to confirm", transcript[cursor:])
                if not match:
                    raise RuntimeError("missing local confirmation")
                answer = match.group(1).decode("ascii")
                confirmations += 1
            os.write(master, answer.encode("utf8") + b"\r")
            cursor = len(transcript)
    rc = client.wait(timeout=1)
    if answers:
        raise RuntimeError("missing expected terminal prompts")
    # No raw terminal content or secret is returned, even in failure cases.
    if any(value.encode("utf8") in transcript for value in case["forbidden"]):
        raise RuntimeError("terminal exposed a protected value")
    print(json.dumps({"ok": rc == 0, "confirmations": confirmations}))
finally:
    os.close(master)
    if client.poll() is None:
        client.kill()
        client.wait()
