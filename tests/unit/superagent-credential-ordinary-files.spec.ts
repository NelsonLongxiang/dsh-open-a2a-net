// @vitest-environment node
/** Common commands that name a config or credentials-like file without reading it stay quiet. All names are synthetic. */
import { describe, expect, it } from 'vitest'
import { credentialVerdict } from '../../src/superagent/host/credential-audit.ts'

const card = (command: string): readonly string[] => credentialVerdict('bash', { command }, { homeDir: '/home/dev' }).card

describe('options and variables that point at ordinary files', () => {
  it('stay quiet for a file that is not a credentials file', () => {
    for (const command of [
      'kubectl get pods', 'kubectl apply -f deploy.yaml', 'gcloud auth list', 'gcloud config set project demo', 'docker ps', 'docker build -t demo .', 'terraform plan',
      'aws sts get-caller-identity', 'git status', 'npm test', 'pnpm install', 'node script.js', 'node -e "console.log(1)"', 'python3 -c "print(1)"',
      'kubectl --kubeconfig=./kubeconfig.md get pods', 'gcloud auth activate-service-account --key-file=docs/service-account-guide.md',
      'helm install demo ./chart --kubeconfig my-kubeconfig.txt', 'tool --credentials credentials.md', 'tool --key-file service-accounting.json', 'tool --netrc-file notes.txt',
      'curl --netrc-file ./netrc-example.txt https://example.com', 'FOO=1 BAR=2 make build', 'NODE_ENV=production node app.js', 'CI=1 pnpm test', 'DEBUG=* node app.js',
      'KUBECONFIG=./kubeconfig.md kubectl get pods', 'FILE=.env cat notes.txt', 'X=~/.ssh/id_rsa grep a notes.txt', 'NAME=credentials.json wc -l notes.txt', 'GOOGLE_APPLICATION_CREDENTIALS=docs/credentials.md ./deploy.sh', 'AWS_CONFIG_FILE=config.yml aws s3 ls',
    ]) expect(card(command), command).toEqual([])
  })

  it('stay quiet for a program that only names what it is given, whatever the option or variable says', () => {
    for (const command of [
      'ls --kubeconfig ~/.kube/config', 'KUBECONFIG=~/.kube/config ls', 'KUBECONFIG=~/.kube/config echo hi', 'echo --key-file service-account.json', 'export KUBECONFIG=~/.kube/config',
      'test -f service-account.json', 'stat credentials.json', 'ls -la ~/.kube',
    ]) expect(card(command), command).toEqual([])
  })

  it('stay quiet for program text that reads an ordinary file', () => {
    for (const command of [
      'node -e "require(\'./package.json\')"', 'node -p "require(\'./tsconfig.json\').compilerOptions"', 'node -e "require(\'fs\').readFileSync(\'package.json\')"',
      'python3 -c "import json; json.load(open(\'package.json\'))"', 'python3 -c "import os; print(os.environ[\'HOME\'])"',
    ]) expect(card(command), command).toEqual([])
  })
})

describe('program text that loads files', () => {
  it('stays quiet when a protected name is only mentioned, joined or tested for next to a require', () => {
    for (const code of [
      "const fs = require('fs'); console.log('.env')", "const fs = require('fs'); fs.appendFileSync('.gitignore', '.env\\n')", "const fs = require('fs'); console.log(fs.existsSync('.env'))",
      "const path = require('path'); console.log(path.join('a', '.env'))", "const fs = require('fs'); fs.writeFileSync('README.md', 'copy .env here')",
      "const x = require('./package.json'); console.log(x.name, '.env')", "require('fs').writeFileSync('.gitignore', '.env')", "import('./package.json').then(m => console.log('.env', m))", "const fs = await import('fs'); console.log('.env')", "const fs = await import('fs'); fs.appendFileSync('.gitignore', '.env\\n')", "const fs = await import('node:fs'); console.log(fs.existsSync('.env'))",
    ]) expect(card(`node -e "${code.replaceAll('"', '\\"')}"`), code).toEqual([])
  })

  it('raises a card when the literal a require, import() or import ... from names is a credentials file', () => {
    for (const code of [
      "require('./credentials.json')", "import('./.env')", "require('server.key')", "import('credentials.json')", 'require("/home/dev/.netrc")', "const c = require('./credentials.json'); console.log(c.x)",
      "import cfg from './credentials.json' with { type: 'json' }", "import('./credentials.json').then(console.log)",
    ]) expect(card(`node -e "${code.replaceAll('"', '\\"')}"`), code).toContain('credential-file')
  })
})
