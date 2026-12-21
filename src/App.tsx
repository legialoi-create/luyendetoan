import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import type { PublicExam, StudentRecord } from './types.ts';
import { auth, checkIsAuthorizedTeacher, signOutTeacher } from './lib/firebase.ts';
import {
  listSubmissionReceipts,
  loadStudentDraft,
  type StudentDraft,
  type StudentReceiptRecord,
} from './lib/draftDb.ts';
import { StudentHome } from './components/student/StudentHome.tsx';

const ExamWorkspace = lazy(() =>
  import('./components/student/ExamWorkspace.tsx').then((m) => ({ default: m.ExamWorkspace }))
);
const StudentResultView = lazy(() =>
  import('./components/student/StudentResultView.tsx').then((m) => ({
    default: m.StudentResultView,
  }))
);
const TeacherAuthGate = lazy(() =>
  import('./components/teacher/TeacherAuthGate.tsx').then((m) => ({
    default: m.TeacherAuthGate,
  }))
);
const TeacherPortal = lazy(() =>
  import('./components/teacher/TeacherPortal.tsx').then((m) => ({ default: m.TeacherPortal }))
);

function RouteLoadingFallback() {
  return (
    <div className="min-h-[40vh] flex items-center justify-center px-4 text-sm text-slate-500">
      Đang tải giao diện...
    </div>
  );
}

type AppRoute = 'home' | 'exam' | 'result' | 'teacher';

export default function App() {
  const [route, setRoute] = useState<AppRoute>('home');

  // Student workflow state
  const [existingDraft, setExistingDraft] = useState<StudentDraft | null>(null);
  const [receipts, setReceipts] = useState<StudentReceiptRecord[]>([]);
  const [activeExamSession, setActiveExamSession] = useState<{
    className: string;
    student: StudentRecord;
    exam: PublicExam;
    draft?: StudentDraft | null;
  } | null>(null);
  const [activeReceipt, setActiveReceipt] = useState<StudentReceiptRecord | null>(null);

  // Firebase Auth readiness gate for Teacher Portal
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [isTeacherAuthorized, setIsTeacherAuthorized] = useState(false);
  const [checkingTeacherRole, setCheckingTeacherRole] = useState(false);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      setFirebaseUser(user);
      if (user) {
        setCheckingTeacherRole(true);
        const allowed = await checkIsAuthorizedTeacher(user);
        setIsTeacherAuthorized(allowed);
        setCheckingTeacherRole(false);
      } else {
        setIsTeacherAuthorized(false);
        setCheckingTeacherRole(false);
      }
      setAuthReady(true);
    });
    return unsubscribe;
  }, []);

  const refreshLocalStudentStore = useCallback(async () => {
    try {
      const [draft, savedReceipts] = await Promise.all([
        loadStudentDraft(),
        listSubmissionReceipts(),
      ]);
      setExistingDraft(draft);
      setReceipts(savedReceipts);
    } catch {
      // IndexedDB unavailable in restricted mode
    }
  }, []);

  useEffect(() => {
    void refreshLocalStudentStore();
  }, [refreshLocalStudentStore]);

  async function handleTeacherLogout() {
    try {
      await signOutTeacher();
    } catch {
      // ignore sign-out errors
    }
    setIsTeacherAuthorized(false);
    setRoute('home');
  }

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="bg-white border-b border-slate-200 px-4 sm:px-6 h-14 sm:h-16 flex items-center justify-between gap-4 sm:gap-8">
        <button
          type="button"
          onClick={() => {
            void refreshLocalStudentStore();
            setRoute('home');
          }}
          className="min-h-[44px] inline-flex items-center text-sm sm:text-lg font-bold tracking-tight text-blue-900 whitespace-nowrap shrink-0 cursor-pointer"
        >
          Toán học · Nam Cửa Việt
        </button>

        <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
          <button
            type="button"
            onClick={() => {
              void refreshLocalStudentStore();
              setRoute('home');
            }}
            className={`hover:text-blue-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              route === 'home' ? 'text-blue-800 font-semibold' : ''
            }`}
          >
            Trang chủ
          </button>
          <button
            type="button"
            disabled={!activeExamSession}
            onClick={() => activeExamSession && setRoute('exam')}
            className={`hover:text-blue-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed ${
              route === 'exam' ? 'text-blue-800 font-semibold' : ''
            }`}
          >
            Bài đang làm
          </button>
          <button
            type="button"
            disabled={!activeReceipt && receipts.length === 0}
            onClick={() => {
              if (activeReceipt) {
                setRoute('result');
              } else if (receipts.length > 0) {
                setActiveReceipt(receipts[0]);
                setRoute('result');
              }
            }}
            className={`hover:text-blue-800 transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed ${
              route === 'result' ? 'text-blue-800 font-semibold' : ''
            }`}
          >
            Kết quả của em
          </button>
        </nav>

        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={() => setRoute(route === 'teacher' ? 'home' : 'teacher')}
            className="min-h-[40px] px-4 py-2 rounded-xl bg-blue-700 hover:bg-blue-800 text-white text-xs sm:text-sm font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {route === 'teacher' ? 'Góc học sinh' : 'Giáo viên'}
          </button>
        </div>
      </header>

      <main className="flex-1">
        <Suspense fallback={<RouteLoadingFallback />}>
          {route === 'home' && (
            <StudentHome
              existingDraft={existingDraft}
              receipts={receipts}
              onStartExam={({ className, student, exam }) => {
                setActiveExamSession({ className, student, exam, draft: null });
                setRoute('exam');
              }}
              onResumeDraft={(draft, exam) => {
                setActiveExamSession({
                  className: draft.className,
                  student: {
                    id: draft.studentId,
                    className: draft.className,
                    orderIndex: 0,
                    fullName: draft.studentName,
                  },
                  exam,
                  draft,
                });
                setRoute('exam');
              }}
              onDraftCleared={() => setExistingDraft(null)}
              onOpenReceipt={(receipt) => {
                setActiveReceipt(receipt);
                setRoute('result');
              }}
              onGoToTeacher={() => setRoute('teacher')}
            />
          )}

          {route === 'exam' && activeExamSession && (
            <ExamWorkspace
              className={activeExamSession.className}
              student={activeExamSession.student}
              exam={activeExamSession.exam}
              initialDraft={activeExamSession.draft}
              onSubmitted={(receipt) => {
                setActiveExamSession(null);
                setActiveReceipt(receipt);
                void refreshLocalStudentStore();
                setRoute('result');
              }}
              onExit={() => {
                void refreshLocalStudentStore();
                setRoute('home');
              }}
            />
          )}

          {route === 'result' && activeReceipt && (
            <StudentResultView
              receipt={activeReceipt}
              onDoAnotherExam={() => {
                setActiveReceipt(null);
                void refreshLocalStudentStore();
                setRoute('home');
              }}
            />
          )}

          {route === 'teacher' && (
            <>
              {!authReady || checkingTeacherRole || !firebaseUser || !isTeacherAuthorized ? (
                <TeacherAuthGate
                  authReady={authReady}
                  checkingRole={checkingTeacherRole}
                  currentUser={firebaseUser}
                  isAuthorized={isTeacherAuthorized}
                  onLogout={() => void handleTeacherLogout()}
                />
              ) : (
                <TeacherPortal
                  token={firebaseUser.uid}
                  username={firebaseUser.email || firebaseUser.displayName || 'Giáo viên'}
                  onLogout={() => void handleTeacherLogout()}
                />
              )}
            </>
          )}
        </Suspense>
      </main>

      <footer className="bg-white border-t border-slate-200 px-4 sm:px-6 py-4 text-center text-xs text-slate-500">
        Trường THCS Nam Cửa Việt · Luyện thi Toán THCS – AI Chấm bài · Năm học 2026–2027 · GV: Lê Gia Lợi
      </footer>
    </div>
  );
}
