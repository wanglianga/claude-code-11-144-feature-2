// 本地演示登录：纯前端模拟身份，无后端、无真实鉴权。
// 测试账号见 README；仅用于标识学员/评审身份与界面署名。

import { useState, type FormEvent } from 'react';

export interface DemoUser {
  username: string;
  role: '学员' | '教师';
  display: string;
}

export const DEMO_ACCOUNTS: (DemoUser & { password: string })[] = [
  { username: 'student', password: 'student123', role: '学员', display: '学员 · 实验操作者' },
  { username: 'reviewer', password: 'review123', role: '教师', display: '教师 · 评审/验证者' },
];

const AUTH_KEY = 'txn-lab-auth-v1';

export function loadAuth(): DemoUser | null {
  try {
    const raw = localStorage.getItem(AUTH_KEY);
    if (!raw) return null;
    const u = JSON.parse(raw) as DemoUser;
    if (u.username && u.role) return u;
    return null;
  } catch {
    return null;
  }
}

export function saveAuth(u: DemoUser): void {
  localStorage.setItem(AUTH_KEY, JSON.stringify(u));
}

export function clearAuth(): void {
  localStorage.removeItem(AUTH_KEY);
}

export function Login({ onLogin }: { onLogin: (u: DemoUser) => void }) {
  const [username, setUsername] = useState('student');
  const [password, setPassword] = useState('student123');
  const [error, setError] = useState<string | null>(null);

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const acc = DEMO_ACCOUNTS.find((a) => a.username === username.trim() && a.password === password);
    if (!acc) {
      setError('账号或密码不正确。演示账号：student / student123，reviewer / review123');
      return;
    }
    const user: DemoUser = { username: acc.username, role: acc.role, display: acc.display };
    saveAuth(user);
    onLogin(user);
  };

  return (
    <div className="login-page">
      <form className="login-card card" onSubmit={submit}>
        <div className="login-logo">🔀</div>
        <h1>事务并发实验台</h1>
        <p className="login-sub">Transaction Concurrency Lab · 本地事务 / 锁 / 死锁模拟器</p>
        <label className="login-field">
          <span>演示账号</span>
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" />
        </label>
        <label className="login-field">
          <span>密码</span>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        {error && <div className="login-error">{error}</div>}
        <button className="btn btn-primary btn-block" type="submit">
          进入实验台
        </button>
        <div className="login-accounts">
          <div className="login-accounts-title">一键填入测试账号（仅本地模拟）</div>
          <div className="button-row">
            {DEMO_ACCOUNTS.map((a) => (
              <button
                key={a.username}
                type="button"
                className="btn btn-ghost btn-small"
                onClick={() => {
                  setUsername(a.username);
                  setPassword(a.password);
                  setError(null);
                }}
              >
                {a.role}：{a.username} / {a.password}
              </button>
            ))}
          </div>
          <p className="login-note">
            本应用为纯前端教学实验：数据表是虚构的整数键→整数映射，不连接真实数据库，也没有采集分析管线。
          </p>
        </div>
      </form>
    </div>
  );
}
