import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CustomersView } from '../components/views/customers-view';
import { RentalsView } from '../components/views/rentals-view';
import { LoginView } from '../components/login-view';

describe('Track A 운영 화면 표시 계약 (정적 React 렌더링)', () => {
  it('실제 빈 고객 목록에는 가상 고객 또는 가상 병합 후보를 표시하지 않는다', () => {
    const html = renderToStaticMarkup(createElement(CustomersView, { customers: [] }));
    expect(html).toContain('등록된 고객이 없습니다.');
    expect(html).not.toContain('010-****-2187');
    expect(html).not.toContain('후보 87%');
    expect(html).not.toContain('병합 승인</button>');
  });
  it('고객 조회 실패를 실제 0건과 구분한다', () => {
    const html = renderToStaticMarkup(createElement(CustomersView, { customers: [], unavailable: true }));
    expect(html).toContain('고객 데이터 미확인');
    expect(html).not.toContain('등록된 고객이 없습니다.');
  });
  it('렌트 정산 공란에는 가상 미수금을 표시하지 않고 미조회 상태를 구분한다', () => {
    const empty = renderToStaticMarkup(createElement(RentalsView, { rentals: [] }));
    const missing = renderToStaticMarkup(createElement(RentalsView, { rentals: [], unavailable: true }));
    expect(empty).toContain('등록된 정산 내역이 없습니다.');
    expect(empty).not.toContain('플러스렌트 서초');
    expect(empty).not.toContain('55,000');
    expect(missing).toContain('정산 데이터 미확인');
    expect(missing).not.toContain('등록된 정산 내역이 없습니다.');
  });
  it('로그인 화면에는 관리자 이메일이나 개발자용 명령 안내가 기본 노출되지 않는다', () => {
    const html = renderToStaticMarkup(createElement(LoginView, { onLoginSuccess: () => {} }));
    expect(html).toContain('type="email"');
    expect(html).toContain('type="password"');
    expect(html).not.toContain('shortsbogo@gmail.com');
    expect(html).not.toContain('set-admin-password');
  });
});
