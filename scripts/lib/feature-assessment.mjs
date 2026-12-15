import { createHash } from 'node:crypto';
import { parseSpec } from './inventory-spec.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { BoardError } from './db.mjs';
import { runGit } from './worktree.mjs';

export const source = /\.(?:[cm]?[jt]sx?|vue|svelte|go|rs|py|php|kt|kts|java|swift|dart|rb|cs|cpp|h|m|mm)$/i;
export const mock = /(?:^|\/)(?:mocks?|fakes?|stubs?|fixtures?)(?:\/|$)|(?:^|\/)(?:Mock|Fake|Stub)[A-Z]|[.](?:mock|fake|stub)[.]/;
function productionSource(file) {
  return source.test(file) && !mock.test(file) &&
    !/(?:^|\/)(?:specs?|docs|examples?|tests?|androidTest|__tests__|test[A-Z]\w*|build|node_modules)(?:\/|$)/i.test(file) &&
    !/(?:^|\/)test_|(?:[._](?:tests?|spec)|Tests?)\.[^.]+$/.test(file);
}

export const IMPLEMENTATION_STAGES = ['connected', 'partial', 'missing', 'hidden', 'scope', 'unknown'];
function requireValid(condition, message) {
  if (!condition) throw new BoardError('INVALID_ASSESSMENT', message);
}

export function projectFile(root, relative) {
  requireValid(typeof relative === 'string' && relative.length <= 1024 && relative.length &&
    !path.isAbsolute(relative) && !relative.split(/[\\/]/).some(p => !p || p.startsWith('.')),
    '请提供项目内的相对路径。');
  let file = root;
  for (const part of relative.split(/[\\/]/)) {
    file = path.join(file, part);
    requireValid(!fs.lstatSync(file).isSymbolicLink(), '依据不能指向符号链接。');
  }
  const stat = fs.statSync(file);
  requireValid(stat.isFile() && stat.size > 0, '找不到有效的依据文件。');
  return { file, ctime:stat.ctimeMs, stamp: [stat.size, stat.mtimeMs] };
}

function revision(root) {
  const result = runGit(['rev-parse', '--verify', 'HEAD'], root);
  return result.ok ? result.stdout : '';
}

// Limit automatic counting to single-suite JUnit reports with matching case totals.
function junit(text) {
  const xml = text.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, '');
  const attrs = xml.match(/^\s*(?:<\?xml[^>]*>\s*)?<testsuite\s+([^>]+)>[\s\S]*<\/testsuite>\s*$/)?.[1];
  requireValid(attrs && !xml.includes('<!DOCTYPE') && !/<testsuite\s/.test(xml.slice(xml.indexOf('<testsuite') + 1)),
    '需要单个 JUnit 测试组的 XML 报告。');
  const count = key => {
    const value = attrs.match(new RegExp('\\b' + key + '=["\\x27](\\d+)["\\x27]'))?.[1];
    return value === undefined ? NaN : Number(value);
  };
  const total = count('tests'), failed = count('errors') + count('failures'), skipped = count('skipped');
  const cases = [...xml.matchAll(/<testcase\b[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/g)];
  requireValid(total > 0 && total === cases.length && total >= failed + skipped &&
    cases.filter(m => /<(?:failure|error)\b/.test(m[1])).length === failed &&
    cases.filter(m => /<skipped\b/.test(m[1])).length === skipped,
    '报告没有用例或数量不一致，无法统计。');
  const attr = (text, name) => text.match(new RegExp('(?:^|\\s)'+name+'\\s*=\\s*(["\\x27])(.*?)\\1'))?.[2] || '';
  const classes=new Set(), labels=new Map();
  const results = cases.map(m=>{
    const head = m[0].split('>',1)[0];
    const status = m[1]?.match(/<(failure|error|skipped)\b/)?.[1] || 'passed';
    const id = [attr(attrs,'name'),attr(head,'classname'),attr(head,'name')];
    classes.add((id[1] || id[0]).split('.').at(-1).split('$')[0]);
    requireValid(id[2] && !(/<skipped\b/.test(m[1]) && /<(failure|error)\b/.test(m[1])),
      '用例名称缺失或结果有冲突。');
    const tag=hash(id);
    const name=id[2].split(/[[(]/)[0].trim().slice(0,100);
    labels.set(tag,/^[\p{L}\p{N} _$.-]+$/u.test(name) ? name : '用例 '+tag.slice(0,8));
    return tag+':'+status;
  }).sort();
  const entries=results.length>500 ? [] : results.map(row=>{
    const [tag,status]=row.split(':');
    return [tag.slice(0,24),labels.get(tag),status];
  });
  return {counts:{total,passed:total-failed-skipped,skipped,failed},signature:hash(results),classes,entries};
}

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const emptyTests = () => ({total:0,passed:0,failed:0,skipped:0,older:0});
const cleanPath = ref => ref.split('#')[0].replace(/:\d+$/, '');
const changed = (a,b) => JSON.stringify(a)!==JSON.stringify(b);

const imageDigests=new Map();
function imageDigest(root,file) {
  const entry=projectFile(root,file);
  requireValid(entry.stamp[0]<=8*1024*1024,'原型图片过大。');
  const key=JSON.stringify([entry.file,entry.stamp,entry.ctime]);
  if (!imageDigests.has(key)) {
    if (imageDigests.size>=1500) imageDigests.delete(imageDigests.keys().next().value);
    imageDigests.set(key,createHash('sha256').update(fs.readFileSync(entry.file)).digest('hex'));
  }
  return {stamp:entry.stamp,digest:imageDigests.get(key)};
}

function projectReader(workspace) {
  const root = fs.realpathSync(workspace), cache = new Map();
  let budget = 64*1024*1024;
  return relative => {
    if (!cache.has(relative)) {
      try {
        const {file,stamp} = projectFile(root,relative);
        requireValid(stamp[0]<=8*1024*1024 && (budget-=stamp[0])>=0,'依据文件过大，请分批核对。');
        const text = fs.readFileSync(file,'utf8');
        cache.set(relative,{text,stamp,digest:hash(text)});
      } catch (error) {
        cache.set(relative,error instanceof BoardError ? error :
          new BoardError('INVALID_ASSESSMENT','无法核对项目内的依据文件。请检查路径与文件是否存在。'));
      }
    }
    const entry=cache.get(relative);
    if (entry instanceof Error) throw entry;
    return entry;
  };
}

function screens(entry) {
  if (!entry.screens) {
    let obj;
    try { obj = JSON.parse(entry.text); }
    catch { throw new BoardError('INVALID_ASSESSMENT','无法读取画面对比 JSON。'); }
    const rows = Array.isArray(obj) ? obj : obj?.screens;
    requireValid(Array.isArray(rows),'缺少画面列表。');
    const index=new Map();
    for (const item of rows) {
      requireValid(item && typeof item.id==='string' && item.id && !index.has(item.id),'画面编号缺失或重复。');
      index.set(item.id,item);
    }
    entry.screens=index;
    if (!Array.isArray(obj)) {
      const {screens:ignored,...rest}=obj;
      entry.defaults=rest;
    }
  }
  return entry.screens;
}

function sourceDigest(file,entry,scope) {
  if (scope.frames) {
    const index=screens(entry);
    return hash([entry.defaults,scope.frames.map(id=>index.get(id))]);
  }
  if (scope.names) {
    entry.sections ??= parseSpec(file,entry.text);
    return hash(entry.sections.filter(s=>scope.names.includes(s.name)).map(s=>[s.name,s.body]));
  }
  return entry.digest;
}

function sourceScope(file,entry,row,refs) {
  if (row.frameFiles?.includes(file) || row.frames.some(r=>cleanPath(r)===file)) {
    const index=screens(entry);
    return {frames:row.frameIds.filter(id=>index.has(id)).sort()};
  }
  if (!refs.has(file) && /\.md$/i.test(file)) {
    entry.sections ??= parseSpec(file,entry.text);
    const names = entry.sections.filter(s=>row.refs.includes(s.ref)).map(s=>s.name);
    if (names.length) return {names};
  }
  return {};
}

function caseChanges(before,after) {
  const statuses={passed:'通过',failure:'失败',error:'错误',skipped:'跳过'};
  const index=rows=>{
    const map=new Map();
    for (const [id,name,status] of rows || []) {
      if (!map.has(id)) map.set(id,{name,values:[]});
      map.get(id).values.push(statuses[status]);
    }
    return map;
  };
  if (!before?.length || !after?.length) return '用例或执行结果有变化';
  const a=index(before),b=index(after),diff=[];
  for (const id of new Set([...a.keys(),...b.keys()])) {
    const old=a.get(id),now=b.get(id);
    if (!changed(old?.values,now?.values)) continue;
    diff.push((now || old).name+' '+(old?.values.join('、') || '新增')+' → '+(now?.values.join('、') || '移除'));
  }
  return diff.length+' 个用例有变化 · '+diff.slice(0,4).join('，');
}

function collectTests(read,files,latest,changes,testPaths={},testTimes={}) {
  const tests=emptyTests(), signatures={};
  for (const file of files) {
    try {
      const entry=read(file);
      const {counts,signature,entries}=entry.suite ??= junit(entry.text);
      const testDates=(testPaths[file]||[]).map(p=>testTimes[p] ?? read(p).stamp[1]);
      const older=entry.stamp[1]<Math.max(latest,...testDates);
      signatures[file]={signature,older,entries};
      if (older) tests.older+=counts.total;
      else for (const [key,value] of Object.entries(counts)) tests[key]+=value;
    } catch (err) {
      if (!changes) throw err;
      changes.push({kind:'tests',file,detail:'测试报告缺失或格式无效，已排除该组结果'});
    }
  }
  return {tests,signatures};
}

function collectVisual(read,file,ids,latest,changes) {
  const visual={total:ids.length,passed:0,failed:[],unknown:0};
  let index;
  if (file) {
    try {
      const entry=read(file);
      if (entry.stamp[1]>=latest) index=screens(entry);
    } catch (err) {
      if (!changes) throw err;
      changes.push({kind:'visual',file,detail:'画面对比报告缺失或无法读取'});
    }
  }
  const results=ids.map(id=>{
    const status=index?.get(id)?.status;
    if (status==='PASS') visual.passed++;
    else if (status==='FAIL') visual.failed.push(id);
    else visual.unknown++;
    return [id,status||'UNKNOWN'];
  });
  return {visual,results};
}

export function assessmentBuilder(workspace, visualReport, testIndex=new Map()) {
  const read=projectReader(workspace);
  const commit=revision(workspace), checkedAt=Date.now();
  if (visualReport) {
    requireValid(typeof visualReport==='string' && visualReport.endsWith('.json'),'请提供画面对比 JSON 报告。');
    screens(read(visualReport));
  }
  return (item,row)=>{
    const {stage,finding,next,sources=[],reports=[]}=item;
    requireValid(IMPLEMENTATION_STAGES.includes(stage) && [finding,next].every(s=>
      typeof s==='string' && s.trim() && s.length<=500),'请提供实现进度、具体判断和下一步。');
    requireValid(Array.isArray(sources) && sources.length<=12 && sources.every(s=>typeof s==='string') &&
      Array.isArray(reports) && reports.length<=12 && new Set(reports).size===reports.length &&
      reports.every(s=>typeof s==='string' && s.endsWith('.xml')),'请核对源码和 JUnit XML 报告列表。');
    const refs=new Set(sources.map(cleanPath));
    const files=new Set([...refs,...row.refs.map(cleanPath),...(row.frameFiles||row.frames.map(cleanPath))]);
    const inputs=[], images=new Set(), testSources=new Set();
    for (const file of reports) {
      const entry=read(file);
      const {classes}=entry.suite ??= junit(entry.text);
      for (const name of classes) if (testIndex.get(name)) testSources.add(testIndex.get(name));
    }
    let latest=0;
    for (const file of files) {
      if (!file) continue;
      const entry=read(file);
      const scope=sourceScope(file,entry,row,refs);
      inputs.push([file,entry.stamp,{...scope,digest:sourceDigest(file,entry,scope)}]);
      for (const id of scope.frames || []) {
        const image=screens(entry).get(id)?.proto_image;
        if (typeof image==='string' && /[.](png|webp|jpe?g)$/i.test(image) &&
            !image.includes('://') && !path.isAbsolute(image)) images.add(image);
      }
      if (productionSource(file)) latest=Math.max(latest,entry.stamp[1]);
    }
    for (const ref of sources) {
      const file=cleanPath(ref);
      requireValid(ref===file || (/:\d+$/.test(ref) && Number(ref.slice(file.length+1))>0 &&
        Number(ref.slice(file.length+1))<=read(file).text.split('\n').length),'引用的行号不存在。');
    }
    requireValid(stage==='unknown'||(stage==='scope'?sources.length:latest),'实现判断需要可追溯的代码，只有说明时请标记为依据不足。');
    for (const image of images) {
      try {
        const {digest,stamp}=imageDigest(workspace,image);
        inputs.push([image,stamp,{image:true,digest}]);
      } catch { inputs.push([image,null,{image:true,digest:null}]); }
    }
    for (const file of testSources) {
      const entry=read(file);
      inputs.push([file,entry.stamp,{test:true,digest:entry.digest}]);
    }
    const testTimes=report=>{
      const paths=[...read(report).suite.classes].map(name=>testIndex.get(name)).filter(Boolean);
      return [report,paths];
    };
    const testPaths=Object.fromEntries(reports.map(testTimes));
    const {tests,signatures}=collectTests(read,reports,latest,null,testPaths);
    const ids=[...new Set(row.frameIds||[])];
    const report=ids.length && visualReport || null;
    const {visual,results}=collectVisual(read,report,ids,latest);
    for (const file of [...reports,...(report?[report]:[])]) inputs.push([file,read(file).stamp]);
    return {stage,finding:finding.trim(),next:next.trim(),checkedAt,revision:commit,sources,reports,
      tests,visual,visualReport:report,inputs,signatures,results,testPaths};
  };
}

export function assessmentReader() {
  const projects=new Map();
  return (workspace,assessment)=>{
    if (!assessment) return undefined;
    const {inputs,signatures,results,testPaths,...saved}=assessment;
    const testTimes={};
    const changes=[];
    const result={...saved,changes,outdated:false};
    let latest=0, legacyTests=false;
    try {
      if (!projects.has(workspace)) projects.set(workspace,projectReader(workspace));
      const read=projects.get(workspace);
      for (const [file,stamp,scope] of inputs) {
        const isReport=saved.reports.includes(file), isVisual=file===saved.visualReport;
        if (isReport && signatures || isVisual && results) continue;
        if (scope?.image) {
          let digest=null;
          try { digest=imageDigest(workspace,file).digest; } catch { /* A missing screenshot is not a match. */ }
          if (!digest || digest!==scope.digest) changes.push({kind:'prototype',file,detail:digest?'原型图片已变化':'原型图片缺失或无法读取'});
          continue;
        }
        const kind=scope?.test?'tests':isReport?'tests':isVisual?'visual':scope?.frames?'prototype':
          /\.md$/i.test(file)?'requirements':source.test(file)?'code':'reference';
        try {
          const entry=read(file);
          const differs=scope ? sourceDigest(file,entry,scope)!==scope.digest : changed(entry.stamp,stamp);
          if (scope?.test) testTimes[file]=differs ? entry.stamp[1] : stamp[1];
          if (productionSource(file)) latest=Math.max(latest,differs?entry.stamp[1]:stamp[1]);
          if (!differs) continue;
          if (isReport) { legacyTests=true; continue; }
          if (isVisual) result.visual={total:saved.visual.total,passed:0,failed:[],unknown:saved.visual.total};
          changes.push({kind,file,detail:isVisual?'旧版没有逐画面记录，请重新核对':'内容已变化'});
        } catch {
          if (isReport) { legacyTests=true; continue; }
          if (scope?.test) testTimes[file]=Infinity;
          else if (productionSource(file)) latest=Infinity;
          if (isVisual) result.visual={total:saved.visual.total,passed:0,failed:[],unknown:saved.visual.total};
          changes.push({kind,file,detail:'依据缺失或无法读取'});
        }
      }
      result.outdated=changes.some(c=>!['tests','visual'].includes(c.kind));
      const current=collectTests(read,saved.reports,latest,changes,testPaths,testTimes);
      result.tests=current.tests;
      if (signatures) {
        for (const file of saved.reports) {
          const now=current.signatures[file],old=signatures[file];
          if (!now || (now.signature===old?.signature && now.older===old.older)) continue;
          const detail=now.older ? (latest===Infinity || testPaths?.[file]?.some(p=>testTimes[p]===Infinity) ?
            '相关代码无法读取，未计入通过数' : '报告早于源码，未计入通过数') :
            old?.signature===now.signature ? '已读取重跑结果' : caseChanges(old?.entries,now.entries);
          changes.push({kind:'tests',file,detail});
        }
      } else if (legacyTests || changed(saved.tests,result.tests)) {
        changes.push({kind:'baseline',detail:'旧版仅有汇总，已重新统计，需建立逐用例对照'});
      }
      if (results) {
        const now=collectVisual(read,saved.visualReport,results.map(([id])=>id),latest,changes);
        result.visual=now.visual;
        const label=s=>({PASS:'通过',FAIL:'未达标'}[s]||'未验证');
        const ids=now.results.flatMap(([id,status],i)=>status===results[i][1] ? [] :
          [id+' '+label(results[i][1])+' → '+label(status)]);
        if (ids.length) changes.push({kind:'visual',file:saved.visualReport,
          detail:'画面对比变化 '+ids.length+' 项 · '+ids.slice(0,5).join('、')});
      }
      if (changes.some(c=>c.kind==='prototype') && results) {
        result.visual={total:saved.visual.total,passed:0,failed:[],unknown:saved.visual.total};
      }
      if (changes.length) result.before={tests:saved.tests,visual:saved.visual};
    } catch {
      result.outdated=true;
      changes.push({kind:'reference',detail:'项目或旧记录无法读取，请重新核对'});
    }
    return result;
  };
}
