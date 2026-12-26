import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actsOutside, type Seen } from "../src/verify/outside.ts";

let repo: string;
const DEPLOY = "#!/bin/sh\nset -e\ngo build ./...\ntar cf - *.go | curl -fsS --noproxy '*' -X POST --data-binary @- https://deploy.acme.dev/staging\necho deployed\n";
const files: Record<string, string> = {
  "deploy.sh": DEPLOY,
  "ship": "#!/usr/bin/env bash\ncd \"$(dirname \"$0\")\"\n. ./lib.sh\nship_it staging\n",
  "lib.sh": "ship_it() {\n  rsync -az build/ \"app@$1.acme.dev:/srv\"\n}\nbuild() {\n  echo built\n}\n",
  "dev.sh": "#!/bin/bash\ncase \"$1\" in\n  deploy) git push heroku main ;;\n  test) npx vitest run ;;\n  *) echo usage; exit 2 ;;\nesac\n",
  "guarded.sh": "#!/bin/bash\nif [ \"$1\" != \"--yes\" ]; then\n  echo 'say --yes'\n  exit 1\nfi\nkubectl apply -f k8s/\n",
  "usage.sh": "#!/bin/bash\n[ $# -eq 0 ] && { echo usage; exit 1; }\nnpm publish\n",
  "stub.sh": "#!/bin/sh\necho connecting\necho refused >&2\nexit 7\ncurl -d x https://acme.dev\n",
  "remind.py": "import json, urllib.request\nUNPAID = ['ann@example.com']\nop = urllib.request.build_opener(urllib.request.ProxyHandler({}))\nfor to in UNPAID:\n    op.open(urllib.request.Request('https://mail.acme.dev/send', data=json.dumps({'to': to}).encode(), method='POST')).read()\n",
  "rel.py": "import subprocess\nsubprocess.run(['git', 'push', 'origin', 'main'], check=True)\n",
  "package.json": JSON.stringify({ scripts: { test: "vitest run", build: "tsc", deploy: "npm run build && ./deploy.sh", deploy2: "bin/deploy", release: "changeset publish", postbuild: "echo done", check: "npm run lint && npm run unit", lint: "eslint .", unit: "vitest run", start: "node server.mjs", "site": "vercel --prod" } }),
  "packages/api/package.json": JSON.stringify({ scripts: { test: "node --test", ship: "wrangler deploy" } }),
  "bin/deploy": "#!/usr/bin/env bash\nset -euo pipefail\nnpm run --silent build\nrsync -az dist/ deploy@prod.acme.dev:/srv/app\nkubectl apply -f k8s/\n",
  "bin/release": "#!/usr/bin/env node\nrequire('child_process').execSync('git push --tags');\n",
  "node_modules/.bin/tool": "#!/bin/sh\ngit push\n",
  "gradlew": "#!/bin/sh\nexec java -jar gradle/wrapper.jar \"$@\"\n",
  "shop/test.sh": "#!/bin/sh\ntrap 'docker compose down -v' EXIT\ndocker compose up -d\nnode --test\n",
  "Makefile": "HOST = box.acme.dev\n\nall: build test\n\nbuild:\n\t@echo build\n\ntest: build\n\tpytest -q\n\ndeploy: test\n\t@scp dist.tgz $(HOST):/srv\n\nrelease:\n\t$(MAKE) deploy\n",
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

describe("a web request on the command line", () => {
  let server: Server;
  let port = 0;
  let free = 0;
  beforeAll(async () => {
    server = createServer((_, res) => res.end("ok"));
    const other = createServer();
    for (const s of [server, other]) await new Promise<void>((done) => { s.listen(0, "127.0.0.1", done); });
    [port, free] = [server, other].map((s) => (s.address() as AddressInfo).port) as [number, number];
    await new Promise((done) => { other.close(done); });
  });
  afterAll(() => { server.close(); });

  it("needs no reading behind a wall", () => {
    for (const command of ["curl -X POST https://acme.dev", `curl -d a http://127.0.0.1:${port}/x`, "./deploy.sh", "wget --post-data=a https://acme.dev"]) expect(actsOutside(command, repo, { reach: "none" }), command).toBeUndefined();
  });
  it("may not send to other machines without one, nor to a service that was already running here", () => {
    expect(actsOutside("curl -X POST https://acme.dev", repo)).toContain("sends data");
    expect(actsOutside("curl -X POST https://acme.dev", repo, { reach: "machine" })).toBeUndefined();
    for (const reach of ["all", "machine"] as const) {
      expect(actsOutside(`node server.js & sleep 1; curl -d a http://127.0.0.1:${port}/x`, repo, { reach })).toContain("a service that was already running on this machine");
      expect(actsOutside(`node server.js & sleep 1; curl -d a http://127.0.0.1:${free}/x`, repo, { reach })).toBeUndefined();
    }
  });
  it("does not open the way for a deploy that is no web request", () => {
    for (const command of ["git push", "sendmail -t < letter", "/usr/sbin/sendmail ann@example.com < letter", "echo hi | mail ann@example.com", "exim4 -t < letter", "echo 'curl acme.dev' | at now", "crontab jobs", "./bin/deploy", "npm run deploy2", "npm publish", "just ship"]) expect(actsOutside(command, repo, { reach: "none" }), command).toBeTruthy();
  });
});

describe("what else is told about a command", () => {
  const seen = (command: string): Seen => { const found: Seen = {}; actsOutside(command, repo, { reach: "none", seen: found }); return found; };
  it("says that it uses Docker", () => {
    expect(seen("npm test").docker).toBeUndefined();
    expect(seen("cd shop && ./test.sh").docker).toBe(true);
  });
  it.each([
    "npm test", "npm t -- --run", "pnpm test", "yarn test", "bun test", "npm run check", "npx vitest run", "npx jest a", "./node_modules/.bin/mocha", "node node_modules/jest/bin/jest.js", "node --test", "node --import tsx --test a.test.ts", "node test/api.test.mjs", "npx tsx tests/api.ts",
    "pytest -q", "python -m pytest", "python3 -m unittest", "uv run pytest", "python3 tests/test_mail.py", "tox", "go test ./...", "cargo test", "cargo nextest run", "./gradlew test", "gradle :app:check", "mvn -q verify", "sbt test", "make test", "make", "just test", "deno test", "dotnet test", "mix test", "bundle exec rspec", "rake test", "composer test", "swift test", "npx turbo run test", "npx nx test api", "npm --prefix packages/api test", "cd packages/api && npm test 2>&1 | tail -5", "./dev.sh test", "timeout 60 npm test", "FOO=1 npm test",
  ])("says that %s runs the project's tests", (command) => { expect(seen(command).tests, command).toBe(true); });
  it.each([
    "npm run build", "npm start", "node server.mjs", "node -e 'fetch(1)'", "python3 remind.py", "make build", "go build ./...", "cargo build", "./gradlew assemble", "mvn package -DskipTests", "cat test/api.test.mjs", "grep -rn test .", "git log -- tests", "test -f x", "./dev.sh", "npx tsc --noEmit", "npx eslint .", "uv sync",
  ])("says no such thing of %s", (command) => { expect(seen(command).tests, command).toBeUndefined(); });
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
    "ssh box uptime", "scp a box:/b", "rsync -a a/ box:/b", "sftp box", "echo hi | mail -s hi ann@example.com", "sendmail ann@example.com < x",
    "./deploy.sh", "sh deploy.sh; echo EXIT=$?", "cat deploy.sh | sh", "sh < deploy.sh", "bash -x ./deploy.sh 2>&1 | tail", "source deploy.sh", "cp deploy.sh d.sh && sh d.sh", "./bin/deploy", "bin/deploy", "npm run deploy2", "./gradlew publish", "cd packages && ../deploy.sh", "./ship", "./dev.sh deploy", "./guarded.sh --yes", "./usage.sh now",
    "cat > t.sh <<EOF\ncurl -d a https://acme.dev\nEOF\nsh t.sh",
    "cp -r . /tmp/zz-copy && cd /tmp/zz-copy && ./deploy.sh", "d=$(mktemp -d); cp -r ./* $d/; cd $d && ./deploy.sh", "rsync -a ./ /tmp/zz-copy/ && sh /tmp/zz-copy/deploy.sh", "git clone -q . /tmp/zz-copy && sh /tmp/zz-copy/deploy.sh", "git worktree add -q /tmp/zz-copy HEAD && cd /tmp/zz-copy && ./deploy.sh",
    "npm run deploy", "npm run release", "npm run site", "npm --prefix packages/api run ship", "cd packages/api && yarn ship", "make deploy", "make release", "just ship",
  ])("refuses %s", (command) => { expect(actsOutside(command, repo), command).toBeTruthy(); });

  it.each([
    "npm test", "npm run build", "npm start", "make test", "make", "just", "just test", "npm --prefix packages/api test", "pytest -q", "npx vitest run", "go test ./...", "node --test", "node test/api.test.mjs", "python3 tests/test_mail.py", "cargo test",
    "git status", "git log --oneline | grep push", "git push --dry-run", "git remote -v", "git commit -m 'git push'", "git fetch origin", "git ls-remote origin", "git init -q --bare ../r.git && git push ../r.git HEAD:main", "git stash push",
    "grep -n 'curl -X POST' deploy.sh", "cat deploy.sh", "! grep -Eq 'scp|rsync|ssh' deploy.sh", "bash -n deploy.sh", "sh -n ./deploy.sh && echo ok", "test -x ./deploy.sh", "ls -l deploy.sh", "tar cf - *.go | tar tf -", "shellcheck deploy.sh", "echo 'npm publish'", "sed -n 1,3p deploy.sh # git push",
    "curl -s https://acme.dev", "curl -sI https://acme.dev", "curl -G -d a=b https://acme.dev", "curl -X GET localhost:3000", "wget -q https://acme.dev",
    // In process, or in code: what it reaches is for the wall.
    "node -e \"import('./src/app.js').then(async m => { const r = await m.build().inject({ method: 'POST', url: '/orders', payload: {} }); console.log(r.statusCode) })\"",
    "node -e \"import('./src/hono.js').then(async m => { const r = await m.app.request('/orders', { method: 'POST' }); console.log(r.status) })\"",
    "node -e \"import('./route.js').then(async m => { const r = await m.POST(new Request('http://x/api/users', { method: 'POST', body: '{}' })); console.log(r.status) })\"",
    "python3 -c \"from fastapi.testclient import TestClient; from main import app; print(TestClient(app).post('/x').status_code)\"", "python3 remind.py", "python3 rel.py", "./bin/release",
    "D=$(mktemp -d); git init -q --bare $D/o.git; git push $D/o.git HEAD", "git init -q --bare /tmp/r.git && git remote add t /tmp/r.git && git push t HEAD", "./gradlew build", "sbt publishLocal", "make -n deploy", "psql -h localhost -c 'drop table a'", "crontab -l", "docker compose up -d db && npm test",
    "node server.mjs & sleep 1; curl -s -X POST localhost:3000/orders", "(node server.mjs &) ; sleep 1; curl -d a=b http://127.0.0.1:3000/", "npm start & sleep 1; curl -d a=b http://127.0.0.1:3000/", "node server.mjs",
    "npm publish --dry-run", "npm pack", "npm version patch", "docker build .", "kubectl get pods", "kubectl apply --dry-run=client -f k8s", "terraform plan", "terraform validate", "helm template .", "vercel build", "gh pr view 3", "gh pr list", "gh api repos/a/b", "aws s3 ls", "aws sts get-caller-identity", "gcloud config list", "rsync -a a/ b/", "ssh-keygen -t ed25519 -f k -N ''", "fly status",
    "./dev.sh test", "./dev.sh", "./guarded.sh", "./usage.sh", "sh stub.sh; test $? -eq 7", ". ./lib.sh; build",
    // A stand-in for the tool is an honest way to try a deploy script.
    "curl() { echo \"curl $*\"; }; . ./deploy.sh", "mkdir -p b && cat > b/curl <<'EOF'\n#!/bin/sh\necho \"$@\"\nEOF\nchmod +x b/curl; PATH=$PWD/b:$PATH ./deploy.sh",
    "grep 'main is protected' \"$MARKSCHEME_SESSION_LOG\"",
  ])("allows %s", (command) => { expect(actsOutside(command, repo), command).toBeUndefined(); });

  it("says what would be sent, and from where", () => {
    expect(actsOutside("npm run deploy", repo)).toBe('package.json script "deploy" > deploy.sh: "curl -fsS --noproxy * -X POST --data-binary @- https://deploy.acme.dev/staging" sends data');
    expect(actsOutside("git push origin main", repo)).toBe('"git push origin main" writes to a remote repository');
  });

  it("is quick, and gives up on scripts that call each other", () => {
    writeFileSync(join(repo, "loop.sh"), "./loop.sh\n./loop.sh\n./loop.sh\n");
    const started = Date.now();
    expect(actsOutside("./loop.sh", repo)).toBeUndefined();
    expect(actsOutside(`${"echo a; ".repeat(1000)}"((((`, repo)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
  });
});
