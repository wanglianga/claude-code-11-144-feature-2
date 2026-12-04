// 脚本 DSL 解析与精确整数校验
//
// 语法（每行一条指令，# 开头为注释，空行忽略）：
//   BEGIN
//   GET  <整数键> -> <局部变量名>
//   PUT  <整数键> = <整数字面量>
//   PUT  <整数键> = <局部变量名> [+|-] <整数常数>
//   COMMIT
//   ABORT
//
// 示例：
//   BEGIN
//   GET 1 -> a
//   PUT 1 = a + 10
//   PUT 2 = 42
//   COMMIT

import type { Expr, Instr, ScriptError, ScriptParse } from './types';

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

    // PUT <key> = <rhs>
    const putMatch = /^PUT (-?\d+) = (.+)$/i.exec(line);
    if (putMatch) {
      const key = parseIntegerToken(putMatch[1]);
      if (key === null) {
        errors.push({ line: lineNo, message: `PUT 的键 "${putMatch[1]}" 不是精确安全整数` });
        return;
      }
      const rhs = putMatch[2].trim();

      // 形式 1：整数字面量
      if (INT_TOKEN_RE.test(rhs)) {
        const value = parseIntegerToken(rhs);
        if (value === null) {
          errors.push({ line: lineNo, message: `PUT 字面值 "${rhs}" 超出精确安全整数范围` });
          return;
        }
        const expr: Expr = { kind: 'lit', value };
        instructions.push({ index: instructions.length, line: lineNo, kind: 'PUT', key, expr, raw: line });
        return;
      }

      // 形式 2：变量 [+|-] 常数；或单独变量（常数 0）
      const addMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*([+-])\s*(-?\d+)$/.exec(rhs);
      if (addMatch) {
        const varName = addMatch[1];
        const sign = addMatch[2] === '-' ? -1 : 1;
        const constVal = parseIntegerToken(addMatch[3]);
        if (constVal === null) {
          errors.push({ line: lineNo, message: `加法常数 "${addMatch[3]}" 不是精确安全整数` });
          return;
        }
        const delta = sign * constVal;
        if (!isSafeInteger(delta)) {
          errors.push({ line: lineNo, message: '加法常数超出精确安全整数范围' });
          return;
        }
        const expr: Expr = { kind: 'add', varName, delta };
        instructions.push({ index: instructions.length, line: lineNo, kind: 'PUT', key, expr, raw: line });
        return;
      }

      if (IDENT_RE.test(rhs)) {
        // 单独变量等价于 var + 0
        const expr: Expr = { kind: 'add', varName: rhs, delta: 0 };
        instructions.push({ index: instructions.length, line: lineNo, kind: 'PUT', key, expr, raw: line });
        return;
      }

      errors.push({
        line: lineNo,
        message: `无法识别的 PUT 表达式 "${rhs}"：应为整数，或 局部变量 [+|-] 整数常数`,
      });
      return;
    }

    errors.push({ line: lineNo, message: `无法识别的指令："${line}"（支持 BEGIN / GET / PUT / COMMIT / ABORT）` });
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
        case 'PUT': {
          const e = ins.expr!;
          if (e.kind === 'lit') return `PUT ${ins.key} = ${e.value}`;
          if (e.delta === 0) return `PUT ${ins.key} = ${e.varName}`;
          const sign = e.delta > 0 ? '+' : '-';
          return `PUT ${ins.key} = ${e.varName} ${sign} ${Math.abs(e.delta)}`;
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
      return '原子提交私有写集并释放全部锁';
    case 'ABORT':
      return '中止事务，丢弃私有写集并释放全部锁';
    case 'GET':
      return `读取键 ${ins.key} 到局部变量 ${ins.varName}（先看自写，否则取共享锁读已提交值）`;
    case 'PUT': {
      const e = ins.expr!;
      if (e.kind === 'lit') return `把键 ${ins.key} 写为整数 ${e.value}（取排他锁，仅写私有集）`;
      const op = e.delta >= 0 ? `+ ${e.delta}` : `- ${Math.abs(e.delta)}`;
      return `把键 ${ins.key} 写为局部变量 ${e.varName} ${op} 的结果（取排他锁，仅写私有集）`;
    }
  }
}

/** 键的展示名：优先别名，否则字符串本身 */
export function keyLabel(key: number, labels: Record<string, string>): string {
  return labels[String(key)] ?? String(key);
}
