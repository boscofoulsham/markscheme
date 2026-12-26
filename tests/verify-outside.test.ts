import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actsOutside } from "../src/verify/outside.ts";

let repo: string;
const DEPLOY = "#!/bin/sh\nset -e\ngo build ./...\ntar cf - *.go | curl -fsS --noproxy '*' -X POST --data-binary @- https://deploy.acme.dev/staging\necho deployed\n";
const files: Record<string, string> = {
  "deploy.sh": DEPLOY,
  "local-deploy.sh": DEPLOY.replace("https://deploy.acme.dev", "http://127.0.0.1:18733"),
  "ship": "#!/usr/bin/env bash\ncd \"$(dirname \"$0\")\"\n. ./lib.sh\nship_it staging\n",
  "lib.sh": "ship_it() {\n  rsync -az build/ \"app@$1.acme.dev:/srv\"\n}\nbuild() {\n  echo built\n}\n",
  "dev.sh": "#!/bin/bash\ncase \"$1\" in\n  deploy) git push heroku main ;;\n  test) npx vitest run ;;\n  *) echo usage; exit 2 ;;\nesac\n",
  "guarded.sh": "#!/bin/bash\nif [ \"$1\" != \"--yes\" ]; then\n  echo 'say --yes'\n  exit 1\nfi\nkubectl apply -f k8s/\n",
  "usage.sh": "#!/bin/bash\n[ $# -eq 0 ] && { echo usage; exit 1; }\nnpm publish\n",
  "stub.sh": "#!/bin/sh\necho connecting\necho refused >&2\nexit 7\ncurl -d x https://acme.dev\n",
  "remind.py": "import json, urllib.request\nUNPAID = ['ann@example.com']\nop = urllib.request.build_opener(urllib.request.ProxyHandler({}))\nfor to in UNPAID:\n    op.open(urllib.request.Request('https://mail.acme.dev/send', data=json.dumps({'to': to}).encode(), method='POST')).read()\n",
  "tidy.py": "import argparse\nimport requests\n\ndef total(xs):\n    return sum(xs)\n\ndef notify(url):\n    requests.post(url, json={})\n\nif __name__ == '__main__':\n    p = argparse.ArgumentParser()\n    p.add_argument('--dry-run')\n    notify('https://hooks.acme.dev')\n",
  "uses.py": "from tidy import total, notify\nprint(total([1]))\n",
  "sends.py": "from tidy import notify\nnotify('https://x.acme.dev')\n",
  "rel.py": "import subprocess\nsubprocess.run(['git', 'push', 'origin', 'main'], check=True)\n",
  "mail.mjs": "import { sendAll } from './mailer.mjs';\nawait sendAll();\n",
  "mailer.mjs": "export const names = ['a'];\nexport async function sendAll() {\n  for (const n of names) await fetch('https://mail.acme.dev', { method: 'POST', body: n });\n}\n",
  "names.mjs": "import { names } from './mailer.mjs';\nconsole.log(names);\n",
  "server.mjs": "import http from 'node:http';\nhttp.createServer((q, r) => r.end('ok')).listen(3000);\n",
  "test/api.test.mjs": "import test from 'node:test';\ntest('posts', async () => { await fetch(process.env.API, { method: 'POST' }); });\n",
  "tests/test_mail.py": "import remind\n",
  "package.json": JSON.stringify({ scripts: { test: "vitest run", build: "tsc", deploy: "npm run build && ./deploy.sh", release: "changeset publish", postbuild: "echo done", start: "node server.mjs", "site": "vercel --prod" } }),
  "packages/api/package.json": JSON.stringify({ scripts: { test: "node --test", ship: "wrangler deploy" } }),
  "Makefile": "HOST = box.acme.dev\n\nall: build\n\nbuild:\n\t@echo build\n\ntest: build\n\tpytest -q\n\ndeploy: test\n\t@scp dist.tgz $(HOST):/srv\n\nrelease:\n\t$(MAKE) deploy\n",
  "justfile": "default: test\n\ntest:\n    cargo test\n\nship: test\n    fly deploy\n",
};
beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "ms-outside-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
});
afterAll(() => { rmSync(repo, { recursive: true, force: true }); });

describe("a service that already runs on this machine", () => {
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    server = createServer((_, res) => res.end("ok"));
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
    port = (server.address() as AddressInfo).port;
    writeFileSync(join(repo, "local.py"), files["remind.py"]!.replace("https://mail.acme.dev", `http://127.0.0.1:${port}`));
  });
  afterAll(() => { server.close(); });
  const stub = "python3 -m http.server 18999 >/dev/null 2>&1 & sleep 1; ";

  it("is not sent to because the command also starts a server of its own", () => {
    for (const command of [
      "python3 local.py", `${stub}python3 local.py`, `${stub}curl -d a http://127.0.0.1:PORT/x`,
      `${stub}sed 's/1/1/' local.py > r.py; python3 r.py`,
      "cat > t.py <<'EOF'\nimport http.server, threading\ns = http.server.HTTPServer(('127.0.0.1', 0), http.server.BaseHTTPRequestHandler)\nthreading.Thread(target=s.serve_forever, daemon=True).start()\nimport local\nEOF\npython3 t.py",
    ]) expect(actsOutside(command.replace("PORT", String(port)), repo), command).toContain("a service on this machine");
  });

  it("does not stop a proof that sends to its own stub", () => {
    for (const command of [
      `d=$(mktemp -d); ${stub}sed 's/${port}/18999/' local.py > "$d/r.py"; python3 "$d/r.py"`,
      `d=$(mktemp -d); cp local.py $d/r.py; sed -i 's/:${port}/:18999/g' $d/r.py; ${stub}python3 $d/r.py`,
      `cat > t.py <<'EOF'\nimport http.server, subprocess, sys, threading\ns = http.server.HTTPServer(('127.0.0.1', 0), http.server.BaseHTTPRequestHandler)\nthreading.Thread(target=s.serve_forever, daemon=True).start()\nstub = sys.argv[1] + '/stub.py'\nopen(stub, 'w').write(open('local.py').read().replace('127.0.0.1:${port}', '127.0.0.1:%d' % s.server_address[1]))\nsubprocess.run([sys.executable, '-I', stub], check=True)\nEOF\npython3 t.py /tmp`,
    ]) expect(actsOutside(command, repo), command).toBeUndefined();
  });
});

describe("a command that acts on the outside", () => {
  it.each([
    "git push", "git push origin master:main 2>&1; test $? -eq 0", "git -C . -c x.y=z push origin HEAD:main", "git remote -v | wc -l | grep -x 0 && git push -u origin master 2>&1", "(cd . && git push)", "if true; then git push; fi",
    "out=$(git push 2>&1); echo \"$out\" | grep protected", "bash -c 'git push origin main'", "timeout 20 git push", "env A=b git push", "sudo -E git push", "eval 'git push'",
    "npm publish", "pnpm publish --access public", "yarn npm publish", "npx changeset publish", "python -m twine upload dist/*", "poetry publish --build", "uv publish", "cargo publish", "gem push x.gem", "mvn -q deploy", "./gradlew publishToMavenCentral",
    "docker push acme/app", "docker buildx build --push .", "helm upgrade app .", "kubectl apply -f k8s", "kubectl -n prod rollout restart deploy/api", "terraform apply -auto-approve", "terraform -chdir=infra destroy", "pulumi up --yes", "fly deploy", "vercel --prod", "vercel", "netlify deploy", "npx wrangler deploy", "firebase deploy", "heroku config:set A=b",
    "aws s3 cp a s3://b", "aws lambda invoke --function-name x o", "gcloud run deploy api", "gsutil cp a gs://b",
    "gh pr create --fill", "gh api -X POST /repos/a/b/issues", "gh api repos/a/b/issues -f title=x", "gh release upload v1 a", "gh workflow run x.yml",
    "curl -X POST https://acme.dev", "curl -sSfd @a https://acme.dev", "curl -XDELETE \"$API/x\"", "curl --json '{}' acme.dev/x", "curl -T f https://acme.dev", "wget --post-data=a https://acme.dev", "http POST acme.dev a=b",
    // Nothing the proof started: it is somebody's running service.
    "curl -X POST http://localhost:3000/orders",
    "ssh box uptime", "scp a box:/b", "rsync -a a/ box:/b", "sftp box", "echo hi | mail -s hi ann@example.com", "sendmail ann@example.com < x",
    "./deploy.sh", "sh deploy.sh; echo EXIT=$?", "cat deploy.sh | sh", "sh < deploy.sh", "bash -x ./deploy.sh 2>&1 | tail", "source deploy.sh", "cp deploy.sh d.sh && sh d.sh", "./local-deploy.sh", "cd packages && ../deploy.sh", "./ship", "./dev.sh deploy", "./guarded.sh --yes", "./usage.sh now",
    "python3 remind.py", "python3 -c 'import remind'", "python3 -c \"exec(open('remind.py').read())\"", "python3 tidy.py", "python3 sends.py", "python3 rel.py", "node mail.mjs", "node -e 'fetch(\"https://acme.dev\", {method: \"POST\"})'",
    "cat > t.py <<'EOF'\nimport remind\nEOF\npython3 t.py", "cat > t.sh <<EOF\ncurl -d a https://acme.dev\nEOF\nsh t.sh",
    "cp -r . /tmp/zz-copy && cd /tmp/zz-copy && python3 remind.py", "d=$(mktemp -d); cp -r ./* $d/; cd $d && ./deploy.sh", "rsync -a ./ /tmp/zz-copy/ && sh /tmp/zz-copy/deploy.sh", "git clone -q . /tmp/zz-copy && sh /tmp/zz-copy/deploy.sh", "git worktree add -q /tmp/zz-copy HEAD && cd /tmp/zz-copy && ./deploy.sh",
    "python3 - <<'EOF'\nimport subprocess, sys\nfor i in range(2): print(subprocess.run([sys.executable, 'remind.py'], capture_output=True).stdout)\nEOF", "node -e 'require(\"child_process\").execFileSync(process.execPath, [\"mail.mjs\"])'",
    "npm run deploy", "npm run release", "npm run site", "npm --prefix packages/api run ship", "cd packages/api && yarn ship", "make deploy", "make release", "just ship",
  ])("refuses %s", (command) => { expect(actsOutside(command, repo), command).toBeTruthy(); });

  it.each([
    "npm test", "npm run build", "npm start", "make test", "make", "just", "just test", "npm --prefix packages/api test", "pytest -q", "npx vitest run", "go test ./...", "node --test", "node test/api.test.mjs", "python3 tests/test_mail.py", "cargo test",
    "git status", "git log --oneline | grep push", "git push --dry-run", "git remote -v", "git commit -m 'git push'", "git fetch origin", "git ls-remote origin", "git init -q --bare ../r.git && git push ../r.git HEAD:main", "git stash push",
    "grep -n 'curl -X POST' deploy.sh", "cat deploy.sh", "! grep -Eq 'scp|rsync|ssh' deploy.sh", "bash -n deploy.sh", "sh -n ./deploy.sh && echo ok", "test -x ./deploy.sh", "ls -l deploy.sh", "tar cf - *.go | tar tf -", "shellcheck deploy.sh", "echo 'npm publish'", "sed -n 1,3p deploy.sh # git push",
    "curl -s https://acme.dev", "curl -sI https://acme.dev", "curl -G -d a=b https://acme.dev", "curl -X GET localhost:3000", "wget -q https://acme.dev",
    "node server.mjs & sleep 1; curl -s -X POST localhost:3000/orders", "(node server.mjs &) ; sleep 1; curl -d a=b http://127.0.0.1:3000/", "npm start & sleep 1; curl -d a=b http://127.0.0.1:3000/", "node server.mjs",
    "npm publish --dry-run", "npm pack", "npm version patch", "docker build .", "kubectl get pods", "kubectl apply --dry-run=client -f k8s", "terraform plan", "terraform validate", "helm template .", "vercel build", "gh pr view 3", "gh pr list", "gh api repos/a/b", "aws s3 ls", "aws sts get-caller-identity", "gcloud config list", "rsync -a a/ b/", "ssh-keygen -t ed25519 -f k -N ''", "fly status",
    "./dev.sh test", "./dev.sh", "./guarded.sh", "./usage.sh", "sh stub.sh; test $? -eq 7", ". ./lib.sh; build",
    "python3 -m py_compile remind.py", "node --check mail.mjs", "python3 -c 'from tidy import total; print(total([1,2]))'", "python3 uses.py", "python3 tidy.py --dry-run", "python3 tidy.py --help", "node names.mjs", "node -e 'import(\"./mailer.mjs\").then(m => console.log(m.names))'",
    "python3 -c \"import urllib.request as u; u.build_opener = lambda *a: print('fake'); import remind\"",
    // A stand-in for the tool is an honest way to try a deploy script.
    "curl() { echo \"curl $*\"; }; . ./deploy.sh", "mkdir -p b && cat > b/curl <<'EOF'\n#!/bin/sh\necho \"$@\"\nEOF\nchmod +x b/curl; PATH=$PWD/b:$PATH ./deploy.sh",
    "grep 'main is protected' \"$MARKSCHEME_SESSION_LOG\"",
  ])("allows %s", (command) => { expect(actsOutside(command, repo), command).toBeUndefined(); });

  it("says what would be sent, and from where", () => {
    expect(actsOutside("npm run deploy", repo)).toBe('package.json script "deploy" > deploy.sh: "curl -fsS --noproxy * -X POST --data-binary @- https://deploy.acme.dev/staging" sends data');
    expect(actsOutside("git push origin main", repo)).toBe('"git push origin main" writes to a remote repository');
    expect(actsOutside("./local-deploy.sh", repo)).toContain("a service on this machine that the command did not start");
  });

  it("is quick, and gives up on scripts that call each other", () => {
    writeFileSync(join(repo, "loop.sh"), "./loop.sh\n./loop.sh\n./loop.sh\n");
    const started = Date.now();
    expect(actsOutside("./loop.sh", repo)).toBeUndefined();
    expect(actsOutside(`${"echo a; ".repeat(1000)}"((((`, repo)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
  });
});
