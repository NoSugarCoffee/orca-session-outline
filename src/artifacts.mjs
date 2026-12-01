import { basename } from 'node:path';

const documentPath = /\.(?:mdx?|markdown|rst|adoc|txt|pdf|docx?|odt|html?)$/i;
const githubPr = /\/pull\/\d+\/?$/;
const gitlabMr = /\/-\/merge_requests\/\d+\/?$/;

export function jsonValue(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

export function contentText(content, types = ['text', 'output_text']) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(part => types.includes(part?.type) && typeof part.text === 'string')
    .map(part => part.text).join('\n');
}

function succeeded(value) {
  return value?.isError !== true && value?.is_error !== true && value?.ok !== false &&
    value?.success !== false && !value?.error && value?.interrupted !== true &&
    (value?.code == null || value.code === 0 || value.code === '0') &&
    (value?.exit_code == null || value.exit_code === 0) &&
    (value?.metadata?.exit_code == null || value.metadata.exit_code === 0);
}

function webTarget(value) {
  if (typeof value !== 'string' || /\s/.test(value)) return null;
  try {
    const target = new URL(value);
    if (['http:', 'https:'].includes(target.protocol) && !target.username && !target.password) return target;
  } catch { /* Some receipts contain a file path instead of a URL. */ }
  return null;
}

function localDocument(path, action) {
  if (typeof path !== 'string' || path.length > 4096 || !documentPath.test(path) || /[\x00-\x1f]/.test(path)) return [];
  return [{ kind: 'document', action, path, title: basename(path) }];
}

function remoteArtifact(kind, action, value, title) {
  const target = webTarget(value);
  if (!target) return [];
  if (kind === 'pull-request' && !githubPr.test(target.pathname)) return [];
  if (kind === 'merge-request' && !gitlabMr.test(target.pathname)) return [];
  const label = typeof title === 'string' ? title.trim().slice(0, 180) : '';
  const number = target.pathname.split('/').filter(Boolean).at(-1);
  const fallback = kind === 'pull-request' ? 'Pull request #' + number :
    kind === 'merge-request' ? 'Merge request !' + number : 'Document';
  return [{ kind, action, title: label || fallback, url: target.href }];
}

export function patchChanges(changes) {
  if (!changes || typeof changes !== 'object') return [];
  const documents = [];
  for (const [path, change] of Object.entries(changes)) {
    if (change?.type === 'add') documents.push(...localDocument(path, 'created'));
    if (change?.type === 'update') documents.push(...localDocument(change.move_path || path, 'updated'));
  }
  return documents;
}

function structuredTarget(receipt) {
  const body = receipt?.data ?? receipt?.result ?? receipt;
  if (!succeeded(body)) return null;
  const item = body?.document ?? body?.pull_request ?? body?.merge_request ?? body;
  return {
    url: item?.html_url ?? item?.web_url ?? item?.document_url ?? item?.url ?? item?.link,
    title: item?.title ?? item?.name,
  };
}

function receiptBody(raw) {
  let value = jsonValue(raw);
  if (!succeeded(value)) return null;
  if (Array.isArray(value)) value = jsonValue(contentText(value, ['text', 'input_text', 'output_text']));
  if (Array.isArray(value?.content)) value = jsonValue(contentText(value.content));
  return succeeded(value) ? value : null;
}

function afterLiteralBodyFile(command) {
  const opening = /^cat[ \t]+>[ \t]*[\w./-]+[ \t]+<<[ \t]*(['"])([A-Za-z_][A-Za-z0-9_]*)\1[ \t]*\n/.exec(command);
  if (!opening) return command;
  // Shell treats the first delimiter on a line of its own as the end of the literal body.
  const delimiter = '\n' + opening[2] + '\n';
  const end = command.indexOf(delimiter, opening[0].length - 1);
  return end < 0 ? '' : command.slice(end + delimiter.length).trim();
}

const shellWord = /(?:[\w./:@%=-]+|'[^']*'|"[^"\\$`]*")/;
const prValueFlag = /(?:--(?:base|head|title|body|body-file|repo)|-[BHRtFb])/;
const prArgument = '(?:--draft|' + prValueFlag.source + '[ \t]+' + shellWord.source + ')';
const publishPr = new RegExp('^gh[ \t]+pr[ \t]+create(?:[ \t]+' + prArgument + ')*[ \t]*$');

function shellArtifact(command, raw, structured, trustedResult) {
  if (typeof command !== 'string') return [];
  const failFast = command.startsWith('set -e\n');
  const script = failFast ? command.slice('set -e\n'.length) : command;
  command = afterLiteralBodyFile(script);
  const hasBodyFile = command !== script;
  if (failFast) {
    // The create must succeed before later commands can print their own links.
    command = command.split('\n', 1)[0];
    if (!publishPr.test(command)) return [];
  } else if (/[;&|`$<>\n\\]/.test(command) || /(?:^|\s)(?:--dry-run|--web|-w|--help|-h)(?:\s|$)/.test(command)) return [];
  const isPr = /^\s*gh\s+pr\s+create(?:\s|$)/.test(command);
  const isMr = /^\s*glab\s+mr\s+create(?:\s|$)/.test(command);
  const docCmd = /^\s*lark-cli\s+docs\s+\+(create|update)(?:\s|$)/.exec(command);
  if (!isPr && !isMr && !docCmd) return [];
  const output = String(structured?.stdout ?? raw.output ?? raw);
  const exit = raw.exit_code ?? raw.metadata?.exit_code ?? /^Process exited with code (\d+)\b/m.exec(output)?.[1];
  if (!(exit != null && Number(exit) === 0) && !(trustedResult && exit == null)) return [];
  if (failFast) {
    const firstLine = output.split(/\r?\n/, 1)[0].trim();
    // A body file can point to stdout or stderr, including through a symlink.
    if (hasBodyFile && script.split('\n', 2)[1].trim() === firstLine) return [];
    return remoteArtifact('pull-request', 'created', firstLine);
  }
  if (docCmd) {
    const result = receiptBody(output.replace(/^[\s\S]*?^Output:\s*/m, ''));
    const target = structuredTarget(result);
    return remoteArtifact('document', docCmd[1] === 'create' ? 'created' : 'updated', target?.url, target?.title);
  }
  const urls = [...new Set(output.split(/\r?\n/).map(line => line.trim()).filter(line => webTarget(line)))];
  if (urls.length !== 1) return [];
  return remoteArtifact(isPr ? 'pull-request' : 'merge-request', 'created', urls[0]);
}

export function completedReviewArtifacts(item) {
  if (item?.type !== 'CommandExecution' || item.status !== 'completed' || item.exit_code !== 0 ||
      typeof item.aggregated_output !== 'string') return [];
  const argv = item.command;
  if (!Array.isArray(argv) || argv.length !== 3 || typeof argv[0] !== 'string' ||
      !['sh', 'bash', 'zsh'].includes(basename(argv[0])) || !['-c', '-lc'].includes(argv[1])) return [];
  return shellArtifact(argv[2], { output: item.aggregated_output, exit_code: item.exit_code })
    .filter(artifact => artifact.kind === 'pull-request' || artifact.kind === 'merge-request');
}

function patchedDocs(input, raw) {
  if (typeof input !== 'string') return [];
  const requested = new Map();
  for (const [,mode,path] of input.matchAll(/^\*\*\* (Add|Update) File: ([^\n\r]+)$/gm)) {
    requested.set(path, mode === 'Add' ? 'A' : 'M');
  }
  const output = String(raw.output ?? raw);
  if (!/^Success\. Updated the following files:/m.test(output)) return [];
  const artifacts = [];
  for (const [,mode,path] of output.matchAll(/^([AM]) (.+)$/gm)) {
    if (requested.get(path) === mode) artifacts.push(...localDocument(path, mode === 'A' ? 'created' : 'updated'));
  }
  return artifacts;
}

// Code-mode receipts include a status block and one value per printed expression.
// Only accept a single direct tool invocation and its sole printed return value.
function codeModeArtifacts(input, blocks) {
  if (typeof input !== 'string' || !Array.isArray(blocks) || blocks.length !== 2 ||
      !blocks[0]?.text?.startsWith('Script completed') || typeof blocks[1]?.text !== 'string') return [];
  const shell = /^\s*text\(\s*await\s+tools\.exec_command\(\s*\{\s*cmd\s*:\s*(["'`])([\s\S]*?)\1\s*(?:,\s*(?:max_output_tokens|yield_time_ms)\s*:\s*\d+\s*)*\}\s*\)\s*\)\s*;?\s*$/.exec(input);
  if (shell && !shell[2].includes(shell[1]) && !shell[2].includes('\\') && !shell[2].includes('${')) {
    return shellArtifact(shell[2], jsonValue(blocks[1].text) || {}, null, false);
  }
  const patch = /^\s*text\(\s*await\s+tools\.apply_patch\(\s*(["'`])([\s\S]*?)\1\s*\)\s*\)\s*;?\s*$/.exec(input);
  if (!patch || patch[2].includes(patch[1]) || patch[2].includes('${') ||
      !patch[2].startsWith('*** Begin Patch\n') || !patch[2].trimEnd().endsWith('*** End Patch')) return [];
  const answer = receiptBody(blocks[1].text);
  if (answer == null) return [];
  if (blocks[1].text.trim() !== '{}') return patchedDocs(patch[2], answer);
  const docs = [];
  for (const [,mode,path] of patch[2].matchAll(/^\*\*\* (Add|Update) File: ([^\n\r]+)$/gm)) {
    if (!path.includes('\\')) docs.push(...localDocument(path, mode === 'Add' ? 'created' : 'updated'));
  }
  return docs;
}

export function toolArtifacts(call, output, { structured, trustedResult = false } = {}) {
  if (call.name === 'exec') return codeModeArtifacts(call.input, output);
  const raw = receiptBody(output);
  if (raw == null || !succeeded(structured)) return [];
  const { name, input } = call;
  if (typeof name !== 'string') return [];
  if (name === 'apply_patch') return patchedDocs(input, raw);
  if (name === 'Bash' || name === 'exec_command') return shellArtifact(input?.command ?? input?.cmd, raw, structured, trustedResult);

  if (name === 'Write' || name === 'Edit' || name === 'MultiEdit') {
    const path = input?.file_path;
    if (typeof path !== 'string') return [];
    if (structured?.filePath === path) {
      if (structured.type === 'create') return localDocument(path, 'created');
      if (structured.type === 'update' || Array.isArray(structured.structuredPatch)) return localDocument(path, 'updated');
    }
    if (raw === 'File created successfully at: ' + path) return localDocument(path, 'created');
    if (typeof raw === 'string' && raw.startsWith('The file ' + path + ' has been updated successfully.')) return localDocument(path, 'updated');
    return [];
  }

  if (!name.startsWith('mcp__')) return [];
  const operation = name.split('__').at(-1);
  const target = structuredTarget(raw);
  if (operation === 'create_pull_request') return remoteArtifact('pull-request', 'created', target?.url, target?.title);
  if (operation === 'create_merge_request') return remoteArtifact('merge-request', 'created', target?.url, target?.title);
  if (['create_document','create_doc','update_document','update_doc'].includes(operation)) {
    return remoteArtifact('document', operation.startsWith('create') ? 'created' : 'updated', target?.url, target?.title);
  }
  return [];
}
