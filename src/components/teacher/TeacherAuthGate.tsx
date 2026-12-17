import { useState } from 'react';
import type { User } from 'firebase/auth';
import { AlertTriangle, Loader2, LogOut, ShieldCheck } from 'lucide-react';
import {
  BOOTSTRAPPED_ADMIN_EMAIL,
  signInTeacherWithGoogle,
} from '../../lib/firebase.ts';

interface TeacherAuthGateProps {
  authReady: boolean;
  checkingRole: boolean;
  currentUser: User | null;
  isAuthorized: boolean;
  onLogout: () => void;
}

export function TeacherAuthGate({
  authReady,
  checkingRole,
  currentUser,
  isAuthorized,
  onLogout,
}: TeacherAuthGateProps) {
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleGoogleLogin() {
    setError(null);
    setSigningIn(true);
    try {
      await signInTeacherWithGoogle();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('popup-closed-by-user')) {
        setError('Cửa sổ đăng nhập Google đã bị đóng trước khi hoàn tất.');
      } else if (msg.includes('unauthorized-domain')) {
        setError(
          'Tên miền hiện tại chưa được cấp phép trong Firebase Authentication (Authorized domains). Hãy thêm tên miền này trong Firebase Console → Authentication → Settings → Authorized domains.'
        );
      } else {
        setError(msg || 'Không thể đăng nhập bằng Google. Vui lòng thử lại.');
      }
    } finally {
      setSigningIn(false);
    }
  }

  if (!authReady || checkingRole) {
    return (
      <div className="max-w-md mx-auto px-4 py-16 text-center space-y-3">
        <Loader2 className="w-7 h-7 animate-spin text-blue-700 mx-auto" />
        <p className="text-sm text-slate-600">Đang kiểm tra phiên đăng nhập giáo viên...</p>
      </div>
    );
  }

  // Signed in with Google, but email is not an authorized teacher
  if (currentUser && !isAuthorized) {
    return (
      <div className="max-w-md mx-auto px-4 py-12">
        <div className="bg-white border border-amber-200 rounded-2xl p-6 sm:p-8 space-y-5 shadow-xs">
          <div className="space-y-2">
            <div className="w-11 h-11 rounded-xl bg-amber-50 border border-amber-200 flex items-center justify-center text-amber-700">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <h1 className="text-xl font-bold text-slate-900">
              Tài khoản chưa được cấp quyền Giáo viên
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed">
              Bạn đang đăng nhập bằng tài khoản{' '}
              <strong className="text-slate-900">{currentUser.email}</strong>. Tài khoản này chưa có
              quyền quản trị đề thi, hướng dẫn chấm và sổ điểm.
            </p>
            <p className="text-xs text-slate-500 leading-relaxed">
              Vui lòng đăng nhập đúng tài khoản quản trị giáo viên được cấp quyền (
              <span className="font-semibold text-slate-700">{BOOTSTRAPPED_ADMIN_EMAIL}</span>).
            </p>
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5">
            <button
              type="button"
              disabled={signingIn}
              onClick={() => void handleGoogleLogin()}
              className="flex-1 min-h-[44px] px-4 py-2.5 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm font-bold disabled:opacity-60 cursor-pointer"
            >
              {signingIn ? 'Đang chuyển tài khoản...' : 'Chọn tài khoản Google khác'}
            </button>
            <button
              type="button"
              onClick={onLogout}
              className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-sm font-semibold cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
              Đăng xuất
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-md mx-auto px-4 py-12">
      <div className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 space-y-5 shadow-xs">
        <div className="space-y-2">
          <div className="w-11 h-11 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-center text-blue-700">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <h1 className="text-xl font-bold text-slate-900">Đăng nhập khu vực Giáo viên</h1>
          <p className="text-sm text-slate-600 leading-relaxed">
            Đăng nhập bằng tài khoản Google quản trị để quản lý đề thi, hướng dẫn chấm, danh sách
            lớp, bài làm và sổ điểm lưu trữ lâu dài trên Firebase Firestore.
          </p>
        </div>

        {error && (
          <div className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-sm text-red-700 leading-relaxed">
            {error}
          </div>
        )}

        <button
          type="button"
          disabled={signingIn}
          onClick={() => void handleGoogleLogin()}
          className="w-full min-h-[48px] inline-flex items-center justify-center gap-2.5 px-5 py-3 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-sm sm:text-base font-bold disabled:opacity-60 transition-colors cursor-pointer"
        >
          {signingIn ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Đang xác thực Google...</span>
            </>
          ) : (
            <span>Đăng nhập Giáo viên bằng Google</span>
          )}
        </button>

        <p className="text-xs text-slate-500 text-center">
          Chỉ tài khoản quản trị giáo viên được xác thực mới có thể truy cập hướng dẫn chấm và sổ
          điểm.
        </p>
      </div>
    </div>
  );
}
