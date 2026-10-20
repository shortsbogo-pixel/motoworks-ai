'use client';

import { useState } from 'react';
import { AlertTriangle, Users, X } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import type { RoleRecord, UserRecord } from '@/components/app-shell';

export function UsersView({
  users,
  roles,
  onRefresh,
}: {
  users: UserRecord[];
  roles: RoleRecord[];
  onRefresh?: () => void;
}) {
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [newRoleName, setNewRoleName] = useState('');
  const [newRoleDesc, setNewRoleDesc] = useState('');
  const [selectedPerms, setSelectedPerms] = useState<string[]>([
    'view',
    'upload',
    'edit_extraction',
    'review_decide',
  ]);
  const [creating, setCreating] = useState(false);
  const [actionNotice, setActionNotice] = useState('');

  // 신규 사용자 추가 모달 상태
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [formEmail, setFormEmail] = useState('');
  const [formDisplayName, setFormDisplayName] = useState('');
  const [formRole, setFormRole] = useState<'admin' | 'shop_manager' | 'staff' | 'viewer'>('staff');
  const [formShopId, setFormShopId] = useState<string>('');
  const [formPassword, setFormPassword] = useState('');
  const [formConfirmPassword, setFormConfirmPassword] = useState('');
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [formError, setFormError] = useState('');

  const resetForm = () => {
    setFormEmail('');
    setFormDisplayName('');
    setFormRole('staff');
    setFormShopId('');
    setFormPassword('');
    setFormConfirmPassword('');
    setFormError('');
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formEmail.trim() || !formDisplayName.trim() || !formPassword) {
      setFormError('이메일, 표시 이름, 초기 비밀번호를 모두 입력해주세요.');
      return;
    }
    if (formPassword.length < 8) {
      setFormError('비밀번호는 최소 8자 이상이어야 합니다.');
      return;
    }
    if (formPassword !== formConfirmPassword) {
      setFormError('비밀번호와 비밀번호 확인이 일치하지 않습니다.');
      return;
    }

    setFormSubmitting(true);
    setFormError('');
    try {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create_user',
          email: formEmail.trim().toLowerCase(),
          displayName: formDisplayName.trim(),
          role: formRole,
          shopId: formRole === 'admin' ? null : (formShopId || null),
          initialPassword: formPassword,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) {
        throw new Error(data.error || '계정 생성에 실패했습니다.');
      }

      setIsCreateModalOpen(false);
      setActionNotice(`신규 계정 '${formDisplayName}' (${formEmail})이(가) 성공적으로 생성되었습니다.`);
      resetForm();
      onRefresh?.();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '계정 생성 실패');
    } finally {
      setFormSubmitting(false);
    }
  };

  const handleDeleteUser = async (userId: string, email: string) => {
    if (!confirm(`정말로 '${email}' 계정을 삭제하시겠습니까?`)) return;
    setUpdatingId(userId);
    setActionNotice('');
    try {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'delete_user',
          userId,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) throw new Error(data.error || '삭제 처리에 실패했습니다.');
      setActionNotice(data.message || `'${email}' 계정이 삭제되었습니다.`);
      onRefresh?.();
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : '삭제 처리 실패');
    } finally {
      setUpdatingId(null);
    }
  };

  const allAvailablePerms = [
    { key: 'view', label: '기본 조회' },
    { key: 'upload', label: '사진 업로드' },
    { key: 'edit_extraction', label: '판독값 수정' },
    { key: 'review_decide', label: '검수 승인/반려' },
    { key: 'settlement_manage', label: '정산 관리' },
    { key: 'excel_import', label: '엑셀 가져오기' },
    { key: 'excel_export', label: '엑셀 내보내기' },
    { key: 'view_pii', label: '개인정보 열람' },
    { key: 'manage_users', label: '사용자·권한 관리' },
    { key: 'view_audit', label: '감사로그 열람' },
  ];

  const handleUpdateStatus = async (userId: string, nextStatus: string) => {
    setUpdatingId(userId);
    setActionNotice('');
    try {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'update_user_status',
          userId,
          status: nextStatus,
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || '상태 변경에 실패했습니다.');
      setActionNotice(`사용자 상태를 '${nextStatus === 'active' ? '승인(활성)' : nextStatus}'(으)로 변경했습니다.`);
      onRefresh?.();
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : '오류가 발생했습니다.');
    } finally {
      setUpdatingId(null);
    }
  };

  const handleCreateRole = async (e: React.SyntheticEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!newRoleName.trim()) return;
    setCreating(true);
    setActionNotice('');
    try {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create_role',
          name: newRoleName.trim(),
          description: newRoleDesc.trim() || null,
          permissions: selectedPerms,
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) throw new Error(data.error || '역할 생성에 실패했습니다.');
      setActionNotice(`새 권한 그룹 '${newRoleName}'이 생성되었습니다.`);
      setNewRoleName('');
      setNewRoleDesc('');
      onRefresh?.();
    } catch (err) {
      setActionNotice(err instanceof Error ? err.message : '역할 생성 실패');
    } finally {
      setCreating(false);
    }
  };

  const displayUsers = users.length > 0 ? users : [
    {
      id: 'default-owner',
      email: 'shortsbogo@gmail.com',
      displayName: '김 관리자 (기본 관리자)',
      status: 'active',
      createdAt: 1725600000000,
      assignments: [
        {
          id: 'asgn-1',
          shopId: null,
          shopName: '전체 지점',
          role: 'owner',
          roleId: null,
          roleName: '소유자 / 최고 관리자',
        },
      ],
    },
  ];

  return (
    <div className="space-y-6">
      {actionNotice && (
        <div className="rounded-xl border border-[#9bdfd0] bg-[#e4faf4] px-4 py-3 text-sm font-semibold text-[#0b5c4f]">
          {actionNotice}
        </div>
      )}
      <div className="grid gap-6 xl:grid-cols-[1fr_360px]">
        <section className="panel overflow-hidden">
          <div className="flex items-center justify-between p-5 pb-3">
            <div>
              <p className="eyebrow">사용자 계정</p>
              <h2 className="section-title">등록 사용자 및 지점 권한 ({displayUsers.length}명)</h2>
            </div>
            <Button
              type="button"
              onClick={() => setIsCreateModalOpen(true)}
              className="rounded-xl bg-[#0d6d5d] text-xs font-bold text-white hover:bg-[#09594c] flex items-center gap-1.5 shadow-sm px-3.5 py-2"
            >
              <Users size={16} />
              <span>사용자 추가</span>
            </Button>
          </div>
          {displayUsers.map((user) => {
            const isOwnerAccount = user.email.toLowerCase() === 'shortsbogo@gmail.com';
            return (
              <div
                key={user.id}
                className="flex flex-wrap items-center gap-4 border-t border-[#e5eeec] p-5"
              >
                <div className="grid h-10 w-10 place-items-center rounded-full bg-[#e1f5f0] font-black text-[#0c705e]">
                  {user.displayName[0] || '사'}
                </div>
                <div className="min-w-[180px] flex-1">
                  <div className="flex items-center gap-2">
                    <p className="font-bold">{user.displayName}</p>
                    <Badge
                      variant={user.status === 'active' ? 'default' : user.status === 'pending' ? 'outline' : 'secondary'}
                      className={user.status === 'active' ? 'bg-[#0d6d5d]' : user.status === 'pending' ? 'border-[#e69824] text-[#b06a00]' : ''}
                    >
                      {user.status === 'active' ? '승인 완료' : user.status === 'pending' ? '승인 대기' : '정지'}
                    </Badge>
                  </div>
                  <p className="text-xs text-[#758782]">{user.email}</p>
                  {user.assignments.map((asgn) => (
                    <p key={asgn.id} className="mt-1 text-xs text-[#0e7462]">
                      • {asgn.shopName} · {asgn.roleName || asgn.role}
                    </p>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  {user.status === 'pending' && (
                    <Button
                      size="sm"
                      className="rounded-lg bg-[#0d6d5d] text-xs font-bold text-white hover:bg-[#09594c]"
                      disabled={updatingId === user.id}
                      onClick={() => handleUpdateStatus(user.id, 'active')}
                    >
                      {updatingId === user.id ? '처리 중...' : '승인 및 활성화'}
                    </Button>
                  )}
                  {!isOwnerAccount && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-xs text-rose-500 hover:bg-rose-50 hover:text-rose-700"
                      disabled={updatingId === user.id}
                      onClick={() => handleDeleteUser(user.id, user.email)}
                    >
                      삭제
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </section>

        {/* 신규 사용자 추가 모달 */}
        {isCreateModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 animate-in fade-in duration-150">
            <div className="w-full max-w-lg rounded-2xl border border-slate-700 bg-[#161d28] p-6 shadow-2xl text-slate-100 space-y-5">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div className="flex items-center gap-2.5">
                  <div className="grid h-9 w-9 place-items-center rounded-xl bg-amber-500 text-slate-950 font-bold">
                    <Users size={20} />
                  </div>
                  <div>
                    <h3 className="text-lg font-bold text-white">신규 사용자 계정 추가</h3>
                    <p className="text-xs text-slate-400">시스템 접근 권한 및 초기 비밀번호 설정</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => { setIsCreateModalOpen(false); resetForm(); }}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white transition"
                >
                  <X size={18} />
                </button>
              </div>

              {formError && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/15 p-3 text-xs text-rose-200">
                  <AlertTriangle size={16} className="mt-0.5 shrink-0 text-rose-400" />
                  <span>{formError}</span>
                </div>
              )}

              <form onSubmit={handleCreateUser} className="space-y-4">
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-300">
                    이메일 (로그인 ID) *
                  </label>
                  <Input
                    type="email"
                    required
                    placeholder="user@corepartners.kr"
                    value={formEmail}
                    onChange={(e) => setFormEmail(e.target.value)}
                    className="mt-1 h-10 border-slate-700 bg-slate-900/80 text-white placeholder-slate-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-300">
                    표시 이름 (성명/직책) *
                  </label>
                  <Input
                    type="text"
                    required
                    placeholder="홍길동 실장"
                    value={formDisplayName}
                    onChange={(e) => setFormDisplayName(e.target.value)}
                    className="mt-1 h-10 border-slate-700 bg-slate-900/80 text-white placeholder-slate-500"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-300">
                      역할 (권한 그룹) *
                    </label>
                    <select
                      value={formRole}
                      onChange={(e) => setFormRole(e.target.value as any)}
                      className="mt-1 h-10 w-full rounded-md border border-slate-700 bg-slate-900/80 px-3 text-sm text-white focus:outline-none focus:ring-2 focus:ring-amber-500"
                    >
                      <option value="staff">직원 (staff)</option>
                      <option value="shop_manager">지점 관리자 (shop_manager)</option>
                      <option value="viewer">열람자 (viewer)</option>
                      <option value="admin">조직 관리자 (admin)</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-300">
                      소속 센터 (지점)
                    </label>
                    <select
                      value={formShopId}
                      disabled={formRole === 'admin'}
                      onChange={(e) => setFormShopId(e.target.value)}
                      className="mt-1 h-10 w-full rounded-md border border-slate-700 bg-slate-900/80 px-3 text-sm text-white focus:outline-none focus:ring-2 focus:ring-amber-500 disabled:opacity-50"
                    >
                      <option value="">전체 지점 (기본)</option>
                      <option value="yongjeon">진바이크 용전센터</option>
                      <option value="jayang">코아바이크 자양센터</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3 border-t border-slate-800/80 pt-3">
                  <div>
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-300">
                      초기 비밀번호 (8자 이상) *
                    </label>
                    <Input
                      type="password"
                      required
                      placeholder="••••••••"
                      value={formPassword}
                      onChange={(e) => setFormPassword(e.target.value)}
                      className="mt-1 h-10 border-slate-700 bg-slate-900/80 text-white placeholder-slate-500 font-mono"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-300">
                      비밀번호 확인 *
                    </label>
                    <Input
                      type="password"
                      required
                      placeholder="••••••••"
                      value={formConfirmPassword}
                      onChange={(e) => setFormConfirmPassword(e.target.value)}
                      className="mt-1 h-10 border-slate-700 bg-slate-900/80 text-white placeholder-slate-500 font-mono"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-slate-800">
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => { setIsCreateModalOpen(false); resetForm(); }}
                    className="text-slate-400 hover:text-white"
                  >
                    취소
                  </Button>
                  <Button
                    type="submit"
                    disabled={formSubmitting}
                    className="bg-amber-500 font-bold text-slate-950 hover:bg-amber-400"
                  >
                    {formSubmitting ? (
                      <div className="flex items-center gap-1.5">
                        <Spinner className="h-4 w-4" />
                        <span>생성 중...</span>
                      </div>
                    ) : (
                      '계정 등록 완료'
                    )}
                  </Button>
                </div>
              </form>
            </div>
          </div>
        )}
        <aside className="panel p-5">
          <p className="eyebrow">개인정보 및 보안 원칙</p>
          <h2 className="section-title">RBAC 엄격 격리</h2>
          <ul className="mt-5 space-y-3 text-sm leading-6 text-[#5e746e]">
            <li>• <strong>초기 소유자:</strong> shortsbogo@gmail.com 만 최고 권한 보유</li>
            <li>• <strong>신규 가입자:</strong> 승인 대기(pending) 상태로 시작</li>
            <li>• <strong>지점 격리:</strong> 자양센터 / 용전센터 상호 데이터 엄격 분리</li>
            <li>• <strong>개인정보 암호화:</strong> AES-GCM 256비트 암호화 및 SHA-256 해시 검색</li>
            <li>• <strong>전수 감사:</strong> 승인·수정·상태변경 전 과정 영구 로그</li>
          </ul>
        </aside>
      </div>

      <div className="grid gap-6 xl:grid-cols-2">
        <section className="panel p-5 sm:p-6">
          <p className="eyebrow">권한 그룹</p>
          <h2 className="section-title mb-4">커스텀 역할 목록 ({roles.length}개)</h2>
          <div className="space-y-3">
            {roles.length > 0 ? (
              roles.map((role) => (
                <div key={role.id} className="rounded-xl border border-[#e2ece9] bg-[#fbfdfc] p-4">
                  <div className="flex items-center justify-between">
                    <p className="font-bold text-[#0c3a33]">{role.name}</p>
                    <span className="text-xs text-[#6e8580]">{role.description || '설명 없음'}</span>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {role.permissions.map((perm) => (
                      <span key={perm} className="rounded-md bg-[#e4f7f2] px-2 py-0.5 text-[11px] font-semibold text-[#096654]">
                        {perm}
                      </span>
                    ))}
                  </div>
                </div>
              ))
            ) : (
              <p className="text-sm text-[#738a84]">생성된 커스텀 역할이 없습니다. 우측 폼에서 추가할 수 있습니다.</p>
            )}
          </div>
        </section>

        <section className="panel p-5 sm:p-6">
          <p className="eyebrow">역할 생성</p>
          <h2 className="section-title mb-4">새 커스텀 권한 그룹 정의</h2>
          <form onSubmit={handleCreateRole} className="space-y-4">
            <div>
              <label htmlFor="role-name-input" className="text-xs font-bold text-[#445b56]">역할 이름</label>
              <Input
                id="role-name-input"
                value={newRoleName}
                onChange={(e) => setNewRoleName(e.target.value)}
                placeholder="예: 야간 정비반장"
                className="mt-1 h-10 rounded-xl bg-white"
                required
              />
            </div>
            <div>
              <label htmlFor="role-desc-input" className="text-xs font-bold text-[#445b56]">설명 (선택)</label>
              <Input
                id="role-desc-input"
                value={newRoleDesc}
                onChange={(e) => setNewRoleDesc(e.target.value)}
                placeholder="예: 정비 접수 및 판독값 수정 권한만 부여"
                className="mt-1 h-10 rounded-xl bg-white"
              />
            </div>
            <div>
              <span className="text-xs font-bold text-[#445b56]">허용 권한 선택 (세부 10종)</span>
              <div className="mt-2 grid grid-cols-2 gap-2">
                {allAvailablePerms.map((p) => {
                  const checked = selectedPerms.includes(p.key);
                  return (
                    <label key={p.key} className="flex items-center gap-2 text-xs font-medium cursor-pointer">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          if (e.target.checked) setSelectedPerms([...selectedPerms, p.key]);
                          else setSelectedPerms(selectedPerms.filter((k) => k !== p.key));
                        }}
                        className="rounded border-[#a1cac1]"
                      />
                      <span>{p.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>
            <Button
              type="submit"
              disabled={creating || !newRoleName.trim()}
              className="w-full rounded-xl bg-[#0d6d5d] text-white"
            >
              {creating ? '역할 등록 중...' : '새 권한 그룹 생성'}
            </Button>
          </form>
        </section>
      </div>
    </div>
  );
}
