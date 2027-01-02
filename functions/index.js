const { cert, deleteApp, initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

let db;

const GRADE_ORDER = ['초5', '초6', '중1', '중2', '중3', '고1', '고2', '고3'];
const DAY_KEYS = ['Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const SUBJECT_KEYS = ['Reading', 'Listening', 'Grammar', 'Voca', 'Etc'];
const PORTAL_STATE_PATH = 'artifacts/sea-portal-default/public/data/sea_portal/main_state';
const DAILY_REPORTS_PATH = 'artifacts/sea-portal-default/public/data/teamDailyReports';
let PROJECT_ID = 'seattlegi';

function dateInSeoul(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const part = key => parts.find(item => item.type === key).value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

// GitHub Actions cron(7 14 * * * UTC = 23:07 KST)이 지연되면 다음 날 00:00~11:59 KST에 실행된다.
// KST 정오(12:00) 이전 실행은 전날 밤 11시 보고로 귀속되도록 날짜 계산 시각을 12시간 앞당긴다.
// 검증: 23:07 KST -> 당일 11:07 / 00:30·06:15·08:45 KST -> 전날 / 15:00 KST 수동 실행 -> 당일 03:00.
// (8시간 보정은 07:59 KST까지만 전날로 귀속되어 08:00~11:59 KST 실행을 당일로 계산하므로 12시간으로 맞춤)
const REPORT_DATE_SHIFT_MS = 12 * 60 * 60 * 1000;

function reportDateInSeoul(now = new Date()) {
  return dateInSeoul(new Date(now.getTime() - REPORT_DATE_SHIFT_MS));
}

function getSaturdayKey(dateKey) {
  const date = new Date(`${dateKey}T12:00:00Z`);
  const daysSinceSaturday = (date.getUTCDay() + 1) % 7;
  date.setUTCDate(date.getUTCDate() - daysSinceSaturday);
  return date.toISOString().slice(0, 10);
}

function isSecondary(grade) {
  return grade.startsWith('중') || grade.startsWith('고');
}

function getTodayDayKey(dateKey) {
  const day = new Date(`${dateKey}T12:00:00Z`).getUTCDay();
  return DAY_KEYS[(day + 1) % 7];
}

async function getHomeworkItems(grade, student, saturdayKey, dayKey) {
  const sourceCollection = isSecondary(grade) ? 'selfHomework' : 'progress';
  const progressRef = db.doc(`${sourceCollection}/${grade}_${student}_${saturdayKey}`);
  const progressSnap = await progressRef.get();
  const progress = progressSnap.exists ? progressSnap.data() : {};

  if (isSecondary(grade)) {
    return SUBJECT_KEYS.map(key => {
      const item = progress[key] || {};
      return { key, label: key === 'Etc' ? '기타' : key, text: typeof item.text === 'string' ? item.text : '', done: item.done === true };
    }).filter(item => item.text.trim() || item.done || item.key === 'Etc');
  }

  const assignmentSnap = await db.doc(`assignments/${grade}_${saturdayKey}`).get();
  const assigned = assignmentSnap.exists ? assignmentSnap.data()[dayKey] : [];
  const tasks = Array.isArray(assigned) ? assigned : [];
  return tasks.map((text, index) => ({
    label: `${index + 1}번`,
    text: String(text || ''),
    done: progress[`${dayKey}_${index}`] === true
  }));
}

async function collectNonCompliance(dateKey) {
  const rosterSnap = await db.doc('settings/classData').get();
  const roster = rosterSnap.exists ? rosterSnap.data() : {};
  const saturdayKey = getSaturdayKey(dateKey);
  const dayKey = getTodayDayKey(dateKey);
  const students = {};

  for (const grade of GRADE_ORDER) {
    const names = Array.isArray(roster[grade]) ? roster[grade] : [];
    for (const student of names) {
      const homework = await getHomeworkItems(grade, student, saturdayKey, dayKey);
      if (homework.length === 0) continue;
      const completedCount = homework.filter(item => item.done).length;
      const noDone = completedCount === 0;
      const etcItem = isSecondary(grade) ? homework.find(item => item.key === 'Etc') : null;
      const etcMissing = Boolean(etcItem) && !etcItem.done;
      if (noDone || etcMissing) {
        const reasonParts = [];
        if (etcMissing) reasonParts.push('기타(Etc) 미완료');
        if (noDone) reasonParts.push('전체 미표시(0%)');
        students[`${grade}|${student}`] = {
          grade,
          student,
          recordedAt: new Date().toISOString(),
          completedCount,
          totalCount: homework.length,
          reason: reasonParts.join(' · '),
          homework
        };
      }
    }
  }
  return students;
}

async function saveHomeworkReport(dateKey, students) {
  const stateRef = db.doc(PORTAL_STATE_PATH);
  const reportId = `auto_homework_${dateKey}`;
  const report = {
    id: reportId,
    deptId: 'dept2',
    manager: '지훈 매니저',
    type: '숙제 미이행 상황보고',
    content: `${dateKey} 밤 11시 기준 숙제 미이행 학생 ${Object.keys(students).length}명. 상세 명단은 숙제 미이행 학생관리에서 확인하세요.`,
    date: `${dateKey} 23:00`,
    reportDate: dateKey,
    checked: false,
    feedback: '',
    automatic: true,
    source: 'homeworkNonCompliance'
  };

  await db.runTransaction(async transaction => {
    const snap = await transaction.get(stateRef);
    const current = snap.exists && Array.isArray(snap.data().reports) ? snap.data().reports : [];
    const existingIndex = current.findIndex(item => item.id === reportId);
    const next = [...current];
    if (existingIndex >= 0) next[existingIndex] = { ...next[existingIndex], ...report, checked: next[existingIndex].checked === true };
    else next.unshift(report);
    transaction.set(stateRef, { reports: next, updatedAt: new Date().toISOString() }, { merge: true });
  });
}

async function countCollection(path) {
  const snapshot = await db.collection(path).get();
  return snapshot.size;
}

function buildDailyReport(dateKey, deptId, manager, content, source) {
  return {
    id: `auto_${dateKey}_${deptId}_${PROJECT_ID}`,
    date: `${dateKey} 23:00`,
    deptId,
    manager,
    type: '일일 업무 현황 자동보고',
    content,
    checked: false,
    automatic: true,
    source,
    privacy: 'aggregate-only'
  };
}

async function writeTeamReport(dateKey, report) {
  const reportRef = db.doc(`${DAILY_REPORTS_PATH}/${report.id}`);
  await reportRef.set(report, { merge: true });
}

async function publishProjectReports(dateKey) {
  if (PROJECT_ID === 'seattlegi') {
    const students = await collectNonCompliance(dateKey);
    await db.doc(`homeworkNonCompliance/${dateKey}`).set({
      date: dateKey,
      deadline: '23:00',
      finalized: true,
      updatedAt: new Date().toISOString(),
      students
    });
    await saveHomeworkReport(dateKey, students);

    const interviewCount = await countCollection('artifacts/sea-interview-v1/public/data/interviews');
    await writeTeamReport(dateKey, buildDailyReport(
      dateKey, 'dept6', '유진 매니저',
      `상담 일지 데이터 ${interviewCount}건을 확인했습니다. 자동 보고에는 학생·학부모 이름과 상담 내용을 포함하지 않습니다.`,
      'sea-interview-v1'
    ));
    return;
  }

  if (PROJECT_ID === 'sea-timetable') {
    const [timetableCount, progressDoc] = await Promise.all([
      countCollection('artifacts/seattle-english-timetable/public/data/classes'),
      db.doc('artifacts/seattle-english-progress-manager-v4/public/data/store_v4/main_data').get()
    ]);
    await writeTeamReport(dateKey, buildDailyReport(
      dateKey, 'dept1', '서연 매니저',
      `시간표 자료 ${timetableCount}건, 수업 진도 자료 ${progressDoc.exists ? '연결됨' : '미등록'} 상태입니다.`,
      'sea-timetable'
    ));
    return;
  }

  if (PROJECT_ID === 'sea-patten') {
    const patternCount = await countCollection('artifacts/seattle-english-pattern-v1/public/data/students');
    await writeTeamReport(dateKey, buildDailyReport(
      dateKey, 'dept3', '알렉스 매니저',
      `패턴 분석 학생 데이터 ${patternCount}건을 확인했습니다. 리뷰 앱은 현재 클라우드 데이터 연결이 없어 집계에서 제외했습니다.`,
      'sea-patten'
    ));
    return;
  }

  if (PROJECT_ID === 'seattle-english-prep') {
    const prepSnap = await db.doc('examPrep/mainData').get();
    await writeTeamReport(dateKey, buildDailyReport(
      dateKey, 'dept4', '수진 매니저',
      `내신대비 자료 ${prepSnap.exists ? '연결됨' : '미등록'} 상태입니다.`,
      'seattle-english-prep'
    ));
    return;
  }

  if (PROJECT_ID === 'sea-modified') {
    const recordCount = await countCollection('artifacts/sea-modified/public/data/school_records');
    await writeTeamReport(dateKey, buildDailyReport(
      dateKey, 'dept4', '수진 매니저',
      `내신 변형 문제 학교별 자료 ${recordCount}건을 확인했습니다.`,
      'sea-modified'
    ));
    return;
  }

  if (PROJECT_ID === 'sea-payroll') {
    const invoiceCount = await countCollection('artifacts/seattle-english-academy-shared-payroll-v1/public/data/invoices');
    await writeTeamReport(dateKey, buildDailyReport(
      dateKey, 'dept5', '현우 매니저',
      `급여 관리 청구 자료 ${invoiceCount}건을 확인했습니다. 자동 보고에는 개인별 금액과 계좌 정보를 포함하지 않습니다.`,
      'sea-payroll'
    ));
  }
}

async function publishNightlyTeamReports() {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '{}');
  if (!serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is missing or invalid.');
  }

  const projects = [
    'seattlegi', 'sea-timetable', 'sea-patten',
    'seattle-english-prep', 'sea-modified', 'sea-payroll'
  ];
  const dateKey = reportDateInSeoul();

  for (const projectId of projects) {
    PROJECT_ID = projectId;
    const app = initializeApp({ credential: cert(serviceAccount), projectId }, `nightly-${projectId}`);
    db = getFirestore(app);
    try {
      await publishProjectReports(dateKey);
      console.log(`Published ${projectId} reports for ${dateKey}`);
    } finally {
      await deleteApp(app);
    }
  }
}

if (require.main === module) {
  publishNightlyTeamReports().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { publishNightlyTeamReports, dateInSeoul, reportDateInSeoul };
