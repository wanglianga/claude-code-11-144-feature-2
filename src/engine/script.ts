// 脚本 DSL 解析与精确整数校验
//
// 语法（每行一条指令，# 开头为注释，空行忽略）：
//   BEGIN
//   GET    <整数键> -> <局部变量名>
//   PUT    <整数键> = <整数字面量>
//   PUT    <整数键> = <局部变量名> [+|-] <整数常数>
//   INSERT <整数键> = <同上 RHS>      # 仅当当前可见键不存在时成功，否则指令失败且 PC 不前进
//   DELETE <整数键>                  # 仅当当前可见键存在时删除（私有墓碑），否则失败
//   SCAN   <l> <r> [-> <局部变量名>] # 取得 [l,r) 内按键升序键值集合；0<=l<r<=10000
//   COMMIT
//   ABORT
//
// 键域固定为整数 0..9999（SCAN 端点 r 可取 10000）。GET/PUT 仍允许任意安全整数键，
// 以兼容既有场景；范围保护与统一交叠判断只作用于题目键域。
//
// 示例：
//   BEGIN
//   SCAN 10 20 -> rows
//   INSERT 15 = 150
//   DELETE 20
//   PUT 1 = a + 10
//   COMMIT

import type { Expr, Instr, ScriptError, ScriptParse } from './types';
import { isValidDomainKey, isValidPredicate } from './range';

export const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER; // 9007199254740991
export const MIN_SAFE_INTEGER = Number.MIN_SAFE_INTEGER;

/** 严格安全整数判定：必须是整数且在 [-2^53+1, 2^53-1] */
export function isSafeInteger(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= MIN_SAFE_INTEGER && n <= MAX_SAFE_INTEGER;
}

/** 精确加法：结果超出安全范围时返回错误而不是静默精度丢失 */
export function safeAdd(a: number, b: number): { ok: true; value: number } | { ok: false; message: string } {
  const v = a + b;
  if (!isSafeInteger(v)) {
    return {
      ok: false,
      message: `整数运算 ${a} + ${b} = ${v} 超出精确安全范围 [${MIN_SAFE_INTEGER}, ${MAX_SAFE_INTEGER}]，已拒绝`,
    };
  }
  return { ok: true, value: v };
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const INT_TOKEN_RE = /^[+-]?\d+$/;

function parseIntegerToken(token: string): number | null {
  if (!INT_TOKEN_RE.test(token)) return null;
  const n = Number(token);
  if (!isSafeInteger(n)) return null;
  return n;
}

/**
 * 解析 PUT/INSERT 的右侧表达式：整数字面量、变量 [+|-] 常数、或单独变量（+0）。
 * 失败时向 errors 追加一条错误并返回 null。
 */
function parseValueRhs(rhs: string, lineNo: number, errors: ScriptError[], instruction: string): Expr | null {
  // 形式 1：整数字面量
  if (INT_TOKEN_RE.test(rhs)) {
    const value = parseIntegerToken(rhs);
    if (value === null) {
      errors.push({ line: lineNo, message: `${instruction} 字面值 "${rhs}" 超出精确安全整数范围` });
      return null;
    }
    return { kind: 'lit', value };
  }

  // 形式 2：变量 [+|-] 常数；或单独变量（常数 0）
  const addMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*([+-])\s*(-?\d+)$/.exec(rhs);
  if (addMatch) {
    const varName = addMatch[1];
    const sign = addMatch[2] === '-' ? -1 : 1;
    const constVal = parseIntegerToken(addMatch[3]);
    if (constVal === null) {
      errors.push({ line: lineNo, message: `加法常数 "${addMatch[3]}" 不是精确安全整数` });
      return null;
    }
    const delta = sign * constVal;
    if (!isSafeInteger(delta)) {
      errors.push({ line: lineNo, message: '加法常数超出精确安全整数范围' });
      return null;
    }
    return { kind: 'add', varName, delta };
  }

  if (IDENT_RE.test(rhs)) {
    return { kind: 'add', varName: rhs, delta: 0 };
  }

  errors.push({
    line: lineNo,
    message: `无法识别的 ${instruction} 表达式 "${rhs}"：应为整数，或 局部变量 [+|-] 整数常数`,
  });
  return null;
}

function normalizeLine(raw: string): string {
  return raw
    .replace(/#.*$/, '') // 去掉行内注释
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*->\s*/g, ' -> ')
    .replace(/\s*=\s*/g, ' = ');
}

/** 解析脚本；errors 非空时调用方应保留上一份有效脚本，不用于运行 */
export function parseScript(text: string): ScriptParse {
  const errors: ScriptError[] = [];
  const instructions: Instr[] = [];
  const lines = text.split(/\r?\n/);

  lines.forEach((rawLine, i) => {
    const lineNo = i + 1;
    const line = normalizeLine(rawLine);
    if (!line) return;

    const upper = line.toUpperCase();
    if (upper === 'BEGIN' || upper === 'COMMIT' || upper === 'ABORT') {
      instructions.push({ index: instructions.length, line: lineNo, kind: upper as Instr['kind'], raw: line });
      return;
    }

    // GET <key> -> <var>
    const getMatch = /^GET (-?\d+) -> ([A-Za-z_][A-Za-z0-9_]*)$/i.exec(line);
    if (getMatch) {
      const key = parseIntegerToken(getMatch[1]);
      if (key === null) {
        errors.push({ line: lineNo, message: `GET 的键 "${getMatch[1]}" 不是精确安全整数` });
        return;
      }
      instructions.push({
        index: instructions.length,
        line: lineNo,
        kind: 'GET',
        key,
        varName: getMatch[2],
        raw: line,
      });
      return;
    }

    // SCAN <l> <r> [-> <var>]：半开谓词 [l,r)，严格域 0 <= l < r <= 10000
    const scanMatch = /^SCAN (-?\d+) (-?\d+)(?: -> ([A-Za-z_][A-Za-z0-9_]*))?$/i.exec(line);
    if (scanMatch) {
      const l = parseIntegerToken(scanMatch[1]);
      const r = parseIntegerToken(scanMatch[2]);
      if (l === null || r === null) {
        errors.push({ line: lineNo, message: `SCAN 端点 "${scanMatch[1]} ${scanMatch[2]}" 不是精确安全整数` });
        return;
      }
      if (!isValidPredicate(l, r)) {
        errors.push({
          line: lineNo,
          message: `SCAN 区间 [${l}, ${r}) 非法：要求 0 <= l < r <= 10000（键域 0..9999，r 为右端点）`,
        });
        return;
      }
      instructions.push({
        index: instructions.length,
        line: lineNo,
        kind: 'SCAN',
        l,
        r,
        varName: scanMatch[3] ?? undefined,
        raw: line,
      });
      return;
    }

    // DELETE <key>：仅在当前可见键存在时删除（私有墓碑）
    const deleteMatch = /^DELETE (-?\d+)$/i.exec(line);
    if (deleteMatch) {
      const key = parseIntegerToken(deleteMatch[1]);
      if (key === null) {
        errors.push({ line: lineNo, message: `DELETE 的键 "${deleteMatch[1]}" 不是精确安全整数` });
        return;
      }
      if (!isValidDomainKey(key)) {
        errors.push({ line: lineNo, message: `DELETE 的键 ${key} 超出固定键域 0..9999` });
        return;
      }
      instructions.push({ index: instructions.length, line: lineNo, kind: 'DELETE', key, raw: line });
      return;
    }

    // PUT <key> = <rhs>（既有 upsert 语义，键仍允许任意安全整数）
    const putMatch = /^PUT (-?\d+) = (.+)$/i.exec(line);
    if (putMatch) {
      const key = parseIntegerToken(putMatch[1]);
      if (key === null) {
        errors.push({ line: lineNo, message: `PUT 的键 "${putMatch[1]}" 不是精确安全整数` });
        return;
      }
      const expr = parseValueRhs(putMatch[2].trim(), lineNo, errors, 'PUT');
      if (!expr) return;
      instructions.push({ index: instructions.length, line: lineNo, kind: 'PUT', key, expr, raw: line });
      return;
    }

    // INSERT <key> = <rhs>：仅当当前可见键不存在时成功（键域 0..9999）
    const insertMatch = /^INSERT (-?\d+) = (.+)$/i.exec(line);
    if (insertMatch) {
      const key = parseIntegerToken(insertMatch[1]);
      if (key === null) {
        errors.push({ line: lineNo, message: `INSERT 的键 "${insertMatch[1]}" 不是精确安全整数` });
        return;
      }
      if (!isValidDomainKey(key)) {
        errors.push({ line: lineNo, message: `INSERT 的键 ${key} 超出固定键域 0..9999` });
        return;
      }
      const expr = parseValueRhs(insertMatch[2].trim(), lineNo, errors, 'INSERT');
      if (!expr) return;
      instructions.push({ index: instructions.length, line: lineNo, kind: 'INSERT', key, expr, raw: line });
      return;
    }

    errors.push({
      line: lineNo,
      message: `无法识别的指令："${line}"（支持 BEGIN / GET / SCAN / PUT / INSERT / DELETE / COMMIT / ABORT）`,
    });
  });

  // 轻量结构校验（作为警告级错误也会阻止保存为运行脚本？不——结构问题不阻止，只提示）
  return { text, instructions, errors };
}

/** 把指令序列序列化回文本（用于模板/导出展示） */
export function serializeScript(instructions: Instr[]): string {
  return instructions
    .map((ins) => {
      switch (ins.kind) {
        case 'BEGIN':
        case 'COMMIT':
        case 'ABORT':
          return ins.kind;
        case 'GET':
          return `GET ${ins.key} -> ${ins.varName}`;
        case 'SCAN':
          return ins.varName ? `SCAN ${ins.l} ${ins.r} -> ${ins.varName}` : `SCAN ${ins.l} ${ins.r}`;
        case 'DELETE':
          return `DELETE ${ins.key}`;
        case 'PUT':
        case 'INSERT': {
          const e = ins.expr!;
          const key = ins.key!;
          const head = ins.kind;
          if (e.kind === 'lit') return `${head} ${key} = ${e.value}`;
          if (e.delta === 0) return `${head} ${key} = ${e.varName}`;
          const sign = e.delta > 0 ? '+' : '-';
          return `${head} ${key} = ${e.varName} ${sign} ${Math.abs(e.delta)}`;
        }
      }
    })
    .join('\n');
}

/** 脚本的人类可读摘要（UI 行内展示） */
export function describeInstr(ins: Instr): string {
  switch (ins.kind) {
    case 'BEGIN':
      return '开启事务，分配执行编号与开始戳';
    case 'COMMIT':
      return '原子提交私有写集（含插入/删除）并释放全部记录锁与范围保护';
    case 'ABORT':
      return '中止事务，丢弃私有写集并释放全部锁与范围保护';
    case 'GET':
      return `读取键 ${ins.key} 到局部变量 ${ins.varName}（先看自写，否则取共享记录锁读已提交值）`;
    case 'SCAN':
      return `扫描谓词 [${ins.l}, ${ins.r})：先取得覆盖整个谓词的共享范围保护（空结果也保留到事务结束），再按键升序计算键值集合${ins.varName ? ` 到变量 ${ins.varName}` : ''}`;
    case 'DELETE': {
      const key = ins.key!;
      return `删除键 ${key}：先取得 [${key}, ${key + 1}) 排他范围保护；仅当当前可见键存在时写私有删除墓碑，否则指令失败且 PC 不前进`;
    }
    case 'INSERT': {
      const e = ins.expr!;
      const key = ins.key!;
      const rhs = e.kind === 'lit' ? String(e.value) : e.delta === 0 ? e.varName : `${e.varName} ${e.delta >= 0 ? '+' : '-'} ${Math.abs(e.delta)}`;
      return `插入键 ${key}=${rhs}：先取得 [${key}, ${key + 1}) 排他范围保护；仅当当前可见键不存在时成功，已存在则失败停在本指令（不会悄悄变成 PUT）`;
    }
    case 'PUT': {
      const e = ins.expr!;
      if (e.kind === 'lit') return `把键 ${ins.key} 写为整数 ${e.value}（取排他记录锁，仅写私有集）`;
      const op = e.delta >= 0 ? `+ ${e.delta}` : `- ${Math.abs(e.delta)}`;
      return `把键 ${ins.key} 写为局部变量 ${e.varName} ${op} 的结果（取排他记录锁，仅写私有集）`;
    }
  }
}

/** 键的展示名：优先别名，否则字符串本身 */
export function keyLabel(key: number, labels: Record<string, string>): string {
  return labels[String(key)] ?? String(key);
}
