'use strict';
const $=id=>document.getElementById(id), screen=$('screen');
const empty=()=>({users:{},questions:{},questionAnswers:{},sessions:{},attempts:{},wrongNotes:{}});
const savedGroups=['questions','questionAnswers','sessions','attempts','wrongNotes'];
let db=empty(), uid=null, run=null, page=0;
let supabase, activeUserId=null, accountVersion=0, saving=false;
let testModeRequested=false;
const TEST_GUEST_ID='local-test-guest';
const TEST_STORAGE_KEY='eun-pro-test-mode-v1';
let guestMode=false;
let guestCache;

function readGuestData(){
  if(guestCache)return structuredClone(guestCache);
  try{
    return JSON.parse(localStorage.getItem(TEST_STORAGE_KEY))||{};
  }catch{return {};}
}

function writeGuestData(state){
  guestCache=Object.fromEntries(savedGroups.map(group=>[
    group,Object.fromEntries(Object.entries(state[group]).filter(([,value])=>
      (value.ownerId??value.userId)===TEST_GUEST_ID))
  ]));
  try{localStorage.setItem(TEST_STORAGE_KEY,JSON.stringify(guestCache));}
  catch{/* Continue in memory if the browser blocks storage or runs out of space. */}
}

function openGuestTestMode(){
  guestMode=true;
  accountVersion++;
  run=null;
  uid=TEST_GUEST_ID;
  const saved=readGuestData();
  db=empty();
  for(const group of savedGroups){
    if(saved[group]&&typeof saved[group]==='object'&&!Array.isArray(saved[group])){
      db[group]=Object.fromEntries(Object.entries(saved[group]).filter(([,value])=>
        value&&(value.ownerId??value.userId)===TEST_GUEST_ID));
    }
  }
  db.users[uid]={nickname:'체험 사용자',role:'student'};
  addSampleQuestions(db);
  setTestMode(true);
  return openTestCatalog();
}

function leaveGuestTestMode(){
  guestMode=false;
  setTestMode(false);
  accountVersion++;
  uid=null;
  run=null;
  db=empty();
  if(activeUserId)return openAccount(activeUserId);
  if(supabase)auth();
  else show('<h1>로그인</h1><p>서비스에 연결되면 로그인할 수 있습니다. 테스트모드는 바로 이용할 수 있습니다.</p>');
}



async function readData(request){
  const {data,error}=await request;
  if(error)throw error;
  return data;
}

function records(){
  return supabase.from('learning_records');
}

async function loadRecords(filter){
  const rows=[];
  const limit=100;
  for(let offset=0;;offset+=limit){
    const batch=await readData(filter(records().select('kind,id,data'))
      .order('kind').order('id').range(offset,offset+limit-1));
    rows.push(...batch);
    if(batch.length<limit)return rows;
  }
}

async function loadAccount(userId,profile,version){
  const [owned,shared]=await Promise.all([
    loadRecords(query=>query.eq('owner_id',userId).in('kind',savedGroups)),
    loadRecords(query=>query.eq('kind','questions')
      .eq('data->>visibility','public').eq('data->>deleted','false'))
  ]);
  const next=empty();
  next.users[userId]=profile;
  for(const {kind,id,data} of [...shared,...owned])next[kind][id]=data;
  const authors=new Set(shared.map(row=>row.data.ownerId));
  authors.delete(userId);
  await Promise.all([...authors].map(async author=>{
    const record=await readData(records().select('data').eq('kind','users').eq('id',author).maybeSingle());
    if(record)next.users[author]=record.data;
  }));
  if(version!==accountVersion)return;
  addSampleQuestions(next);
  db=next;
  uid=userId;
  if(testModeRequested)await openTestCatalog();
  else dashboard();
}

async function commit(change){
  if(!uid||(!guestMode&&uid!==activeUserId))throw Error('다시 로그인해 주세요.');
  if(saving)throw Error('저장이 진행 중입니다. 잠시 후 다시 시도해 주세요.');
  const current=db, next=structuredClone(current);
  change(next);
  if(guestMode){writeGuestData(next);db=next;return;}
  const changes=[];
  for(const kind of savedGroups){
    for(const [id,data] of Object.entries(next[kind])){
      const prior=current[kind][id]??null;
      if(JSON.stringify(prior)!==JSON.stringify(data))changes.push({kind,id,prior,data});
    }
  }
  if(!changes.length)return;
  saving=true;
  try{
    await readData(supabase.rpc('save_learning_records',{changes}));
    if(db===current)db=next;
  }finally{saving=false}
}

async function readAnswer(key){
  if(db.questionAnswers[key])return db.questionAnswers[key];
  if(guestMode)throw Error('등록된 정답을 찾을 수 없습니다.');
  const record=await readData(records().select('data').eq('kind','questionAnswers').eq('id',key).maybeSingle());
  if(!record)throw Error('등록된 정답을 찾을 수 없습니다.');
  return record.data;
}

async function logout(){
  if(guestMode)return leaveGuestTestMode();
  setTestMode(false);
  await readData(supabase.auth.signOut({scope:'local'}));
}

const id=()=>crypto.randomUUID(), now=()=>new Date().toISOString();
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const msg=(s='',error=false)=>{$('message').textContent=s;$('message').className=error?'error':''};
function show(html){closeProblemCamera?.();closePdfImport?.();page++;screen.innerHTML=html;$('home').hidden=!uid;$('logout').hidden=!uid;$('logout').textContent=guestMode?'체험 종료':'로그아웃';$('adminMode').hidden=guestMode;msg()}
function guard(fn){return async(...args)=>{try{await fn(...args)}catch(e){msg(authError(e),true)}}}
function click(name,fn){$(name).onclick=guard(fn)}
function submit(name,fn){$(name).onsubmit=guard(async e=>{e.preventDefault();const f=e.currentTarget,b=f.querySelector('[type=submit]');if(b.disabled)return;b.disabled=true;try{await fn(new FormData(f))}finally{b.disabled=false}})}
const field=(name,label,value='',type='text')=>`<label>${label}<input name="${name}" type="${type}" value="${esc(value)}"></label>`;
const select=(name,label,values,value='')=>`<label>${label}<select name="${name}">${values.map(([v,t])=>`<option value="${esc(v)}" ${v===value?'selected':''}>${esc(t)}</option>`).join('')}</select></label>`;
const btn=(name,label,cls='secondary')=>`<button type="button" id="${esc(name)}" class="${cls}">${label}</button>`;
const val=(f,k)=>String(f.get(k)??'').trim();
const authLabels={
  'invalid_credentials':'이메일 또는 비밀번호를 확인해 주세요.',
  'user_already_exists':'이미 가입된 이메일입니다. 로그인으로 이동해 주세요.',
  'email_exists':'이미 가입된 이메일입니다. 로그인으로 이동해 주세요.',
  'weak_password':'Supabase 비밀번호 조건을 확인해 주세요.',
  'email_provider_disabled':'Supabase에서 이메일 로그인을 활성화해 주세요.',
  'email_not_confirmed':'이메일 확인 링크를 열고 다시 로그인해 주세요.',
  '40001':'다른 곳에서 데이터가 변경되었습니다. 새로고침한 뒤 다시 시도해 주세요.',
  '42501':'Supabase 접근 정책과 로그인 상태를 확인해 주세요.',
  'PGRST205':'Supabase SQL Editor에서 supabase.sql을 실행해 주세요.',
  'PGRST202':'Supabase SQL Editor에서 관리자 모드용 supabase-admin.sql을 실행해 주세요.'
};
function authError(error){
  return authLabels[error.code]||error.message||'처리 중 오류가 발생했습니다.';
}

function auth(signup=false,initialEmail=''){
  const passwordHint=signup?'<p class="muted" id="signup-password-hint">비밀번호는 8자리 이상 가능합니다.</p>':'';
  const loginImage=signup?'':'<img class="login-image" src="images/eun_note.png" alt="" width="1254" height="1254">';
  show(`
    <h1>${signup?'회원가입':testModeRequested?'테스트모드 로그인':'로그인'}</h1>
    <form id="auth"${signup?'':' class="login-layout"'} novalidate>
      <div>
        ${field('email','이메일',initialEmail,'email')}
        ${field('password','비밀번호','','password')}
        ${passwordHint}
        <div class="actions">
          <button type="submit">${signup?'가입하기':'로그인'}</button>
          ${btn('switch',signup?'로그인으로':'회원가입')}
          ${signup?'':btn('resendConfirmation','확인 메일 다시 보내기')}
        </div>
      </div>
      ${loginImage}
    </form>`);
  if(signup)$('auth').elements.password.setAttribute('aria-describedby','signup-password-hint');
  const emailInput=$('auth').elements.email;
  click('switch',()=>auth(!signup,emailInput.value));
  if(!signup)click('resendConfirmation',async()=>{
    const email=emailInput.value.trim().toLowerCase();
    if(!email||!emailInput.validity.valid)throw Error('가입할 때 사용한 이메일을 입력해 주세요.');
    const button=$('resendConfirmation'), authPage=page;
    button.disabled=true;
    try{
      await readData(supabase.auth.resend({type:'signup',email,options:{emailRedirectTo:new URL('.',location.href).href}}));
      if(page===authPage)msg('재발송을 요청했습니다. 받은메일함과 스팸메일함을 확인해 주세요.');
    }finally{button.disabled=false;}
  });
  submit('auth',async f=>{
    const email=val(f,'email').toLowerCase(),password=String(f.get('password')||'');
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw Error('올바른 이메일을 입력해 주세요.');
    if(!password)throw Error('비밀번호를 입력해 주세요.');
    if(signup){
      if(password.length<8)throw Error('비밀번호는 8자리 이상 입력해 주세요.');
      const data=await readData(supabase.auth.signUp({email,password,options:{emailRedirectTo:new URL('.',location.href).href}}));
      if(!data.session&&data.user?.identities?.length===0){
        throw Error(authLabels.user_already_exists);
      }
      if(!data.session){auth(false,email);msg('가입할 이메일이 본인임을 확인하기 위해, 이메일주소로 확인링크를 보냈습니다. 확인링크를 클릭 후, 로그인이 가능합니다.');}
    }else await readData(supabase.auth.signInWithPassword({email,password}));
  });
}

function completeProfile(userId){
  show(`<h1>프로필 설정</h1><form id="profile">${field('nickname','다른 회원에게 표시할 닉네임')}${select('role','사용자 유형',[['','선택'],['teacher','선생님'],['student','학생']])}<div class="actions"><button type="submit">저장</button>${btn('profileLogout','로그아웃')}</div></form>`);
  click('profileLogout',logout);
  submit('profile',async f=>{
    const nickname=val(f,'nickname'),role=val(f,'role');
    if(!nickname||nickname.length>30)throw Error('닉네임을 1~30자로 입력해 주세요.');
    if(!['teacher','student'].includes(role))throw Error('사용자 유형을 선택해 주세요.');
    const profile={nickname,role};
    await readData(records().insert({kind:'users',id:userId,owner_id:userId,data:profile}));
    if(activeUserId===userId)await openAccount(userId);
  });
}

let adminMode=false;

async function enterAdminMode(){
  setTestMode(false);
  if(!uid){msg('관리자 계정으로 로그인한 뒤 관리자 모드를 눌러 주세요.');return;}
  if(adminMode){await openAccount(activeUserId);return;}
  const account=uid, version=accountVersion;
  const allowed=await readData(supabase.rpc('is_learning_admin'));
  if(!allowed)throw Error('관리자 권한이 부여된 계정으로 로그인해 주세요.');
  if(version!==accountVersion||uid!==account)return;
  show(`<h1>관리자 모드</h1><form id="adminPin"><label>관리자 모드 PIN<input name="pin" type="password" inputmode="numeric" autocomplete="off" required></label><div class="actions"><button type="submit">관리자 모드 열기</button>${btn('adminCancel','취소')}</div></form>`);
  const pinPage=page;
  click('adminCancel',dashboard);
  submit('adminPin',async form=>{
    if(val(form,'pin')!=='1004')throw Error('PIN이 올바르지 않습니다.');
    const rows=await loadRecords(query=>query);
    if(version!==accountVersion||uid!==account||page!==pinPage)return;
    const next=empty();
    for(const {kind,id,data} of rows)next[kind][id]=data;
    addSampleQuestions(next);
    db=next;
    adminMode=true;
    $('adminMode').textContent='관리자 모드 나가기';
    adminDashboard();
  });
}

function adminDashboard(){
  const questions=Object.values(db.questions).filter(q=>!q.deleted&&q.ownerId!==sampleOwnerId);
  const sessions=Object.values(db.sessions);
  show(`<h1>관리자 모드</h1><div class="actions">${btn('adminAdd','문제 등록')}</div>
    <section><h2>전체 회원</h2>
      ${Object.values(db.users).map(user=>`<p>${esc(user.nickname)} · ${user.role==='teacher'?'선생님':'학생'}</p>`).join('')}
    </section>
    <section><h2>전체 문제</h2>
      ${questions.map(q=>`<article class="card"><h3>${esc(q.text||'이미지 문제')}</h3>
        <p>${esc(db.users[q.ownerId]?.nickname||'알 수 없음')} · ${q.visibility==='public'?'공개':'비공개'}</p>
        <div class="actions">${btn('adminEdit-'+q.id,'수정')}${btn('adminDelete-'+q.id,'삭제','danger')}</div>
      </article>`).join('')||'<p>등록된 문제가 없습니다.</p>'}
    </section>
    <section><h2>전체 학습 기록</h2>
      ${sessions.map(s=>{
        const attempts=s.questionIds.map(key=>db.attempts[s.id+'_'+key]).filter(Boolean);
        const correct=attempts.filter(attempt=>attempt.isCorrect).length;
        return `<article class="card"><h3>${esc(db.users[s.userId]?.nickname||'알 수 없음')}</h3>
          <p>${esc(new Date(s.createdAt).toLocaleString('ko-KR'))} · ${s.status==='completed'?'완료':'진행 중'}</p>
          <p>전체 ${s.questionIds.length}문제 · 제출 ${attempts.length}개 · 정답 ${correct}개</p>
        </article>`;
      }).join('')||'<p>저장된 학습 기록이 없습니다.</p>'}
    </section>`);
  click('adminAdd',()=>editor());
  for(const q of questions){
    click('adminEdit-'+q.id,()=>editor(q.id));
    click('adminDelete-'+q.id,async()=>{
      if(!confirm('이 문제를 삭제할까요?'))return;
      const version=accountVersion;
      await commit(data=>{
        data.questions[q.id].deleted=true;
        data.questions[q.id].updatedAt=now();
      });
      if(version===accountVersion&&adminMode){adminDashboard();msg('문제가 삭제되었습니다.');}
    });
  }
}

function returnFromEditor(){
  if(adminMode)adminDashboard();
  else bank(false);
}


async function openAccount(userId){
  if(guestMode&&!userId)return;
  if(guestMode){guestMode=false;setTestMode(false);}
  const version=++accountVersion;
  adminMode=false;
  $('adminMode').textContent='관리자 모드';
  uid=null;
  run=null;
  db=empty();
  if(!userId){auth();return}
  show('<p>학습 데이터를 불러오는 중입니다.</p>');
  try{
    const profile=await readData(records().select('data').eq('kind','users').eq('id',userId).maybeSingle());
    if(version!==accountVersion)return;
    if(profile)await loadAccount(userId,profile.data,version);
    else completeProfile(userId);
  }catch(error){
    if(version!==accountVersion)return;
    show(`<h1>학습 데이터를 불러오지 못했습니다.</h1><div class="actions">${btn('reload','다시 시도')}${btn('loadLogout','로그아웃')}</div>`);
    msg(authError(error),true);
    click('reload',()=>openAccount(userId));
    click('loadLogout',logout);
  }
}

async function initializeSupabase(){
  const config=JSON.parse($('supabase-config').textContent);
  if(!config.url||!config.publishableKey){
    show('<h1>Supabase 설정이 필요합니다.</h1><p>프로젝트 URL과 Publishable Key를 index.html의 supabase-config에 입력해 주세요.</p>');
    return;
  }
  if(!config.publishableKey.startsWith('sb_publishable_')){
    throw Error('Supabase Publishable Key를 입력해 주세요.');
  }
  const {createClient}=await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
  supabase=createClient(config.url,config.publishableKey);
  supabase.auth.onAuthStateChange((event,session)=>{
    const userId=session?.user.id??null;
    if(event!=='INITIAL_SESSION'&&userId===activeUserId)return;
    activeUserId=userId;
    // Defer database calls until the authentication callback has returned.
    setTimeout(()=>{if(userId===activeUserId)openAccount(userId)},0);
  });
}

const learningMenu=[
  ['mine','개인 문제은행','나만의 문제 등록 및 관리',()=>bank(false)],
  ['public','공개 문제은행','공개 문제 검색 및 복제',()=>bank(true)],
  ['learn','문제 풀기','조건별 랜덤 학습',learning],
  ['wrong','오답노트','틀린 문제 다시 풀기',notes],
  ['results','학습 결과','저장된 학습 기록',results]
];

function learningMenuHtml(){
  return `<div class="grid">${learningMenu.map(([key,title,description])=>
    `<article class="card"><h2>${title}</h2><p>${description}</p>${btn(key,'열기')}</article>`
  ).join('')}</div>`;
}

function bindLearningMenu(){
  for(const [key,,,action] of learningMenu)click(key,action);
}

function dashboard(){
  if(!uid)return auth();
  const user=db.users[uid];
  show(`<h1>${esc(user.nickname)}님의 학습 공간</h1><p>${user.role==='teacher'?'선생님':'학생'} 대시보드</p>${learningMenuHtml()}`);
  bindLearningMenu();
}
const accessible=q=>!!uid&&q&&!q.deleted&&(q.ownerId===uid||(!q.draft&&q.visibility==='public'));
const own=q=>!!uid&&q&&!q.deleted&&q.ownerId!==sampleOwnerId&&(adminMode||q.ownerId===uid);
const all=()=>Object.values(db.questions).filter(accessible);
const categories=[['grade','학년'],['subject','과목'],['unit','대단원'],['topic','소주제']];
function filters(edit=false,q={}){return `<div class="grid">${categories.map(([k,t])=>edit?`<label>${t}<input name="${k}" list="list-${k}" value="${esc(q[k])}"><datalist id="list-${k}">${[...new Set(all().map(x=>x[k]).filter(Boolean))].map(v=>`<option value="${esc(v)}"></option>`).join('')}</datalist></label>`:select(k,t,[['','전체'],...[...new Set(all().map(x=>x[k]).filter(Boolean))].map(v=>[v,v])],q[k])).join('')}${select('difficulty','난이도',[['',edit?'선택':'전체'],['상','상'],['중','중'],['하','하']],q.difficulty)}</div>`}
const getFilters=f=>Object.fromEntries([...categories.map(x=>x[0]),'difficulty'].map(k=>[k,val(f,k)]));
const matches=(q,f)=>Object.entries(f).every(([k,v])=>!v||q[k]===v);
const source=q=>[q.bookName&&`문제집: ${q.bookName}`,q.bookPage&&`쪽수: ${q.bookPage}`,q.bookNumber&&`번호: ${q.bookNumber}`].filter(Boolean).join(" · ");
const image=q=>q.imagePath&&/^data:image\/(jpeg|png|webp);base64,/.test(q.imagePath)?`<img src="${esc(q.imagePath)}" alt="문제 첨부 이미지">`:'';
function bank(pub=false,draftsOnly=false){show(`<h1>${pub?'공개 문제은행':draftsOnly?'PDF 초안':'개인 문제은행'}</h1><div class="actions">${btn('mine','개인 문제은행')}${btn('public','공개 문제은행')}${pub?'':btn('draftBank','PDF 초안')+btn('openPdfBatch','PDF로 문제 한꺼번에 읽기')}${btn('add','문제 등록','')}</div><form id="search">${filters()}${field('keyword','검색어')}<button type="submit">검색</button></form><div id="list"></div>`);click('mine',()=>bank(false));click('public',()=>bank(true));if(!pub){click('draftBank',()=>bank(false,true));click('openPdfBatch',openPdfBatchSetup);}click('add',()=>editor());function draw(f={},keyword=''){const rows=all().filter(q=>(pub?q.visibility==='public'&&!q.draft:q.ownerId===uid&&(!draftsOnly||q.draft))&&matches(q,f)&&[q.text,q.grade,q.subject,q.unit,q.topic,q.bookName,q.bookPage,q.bookNumber].join(' ').toLowerCase().includes(keyword.toLowerCase()));if(draftsOnly)rows.sort((a,b)=>(a.bookName||'').localeCompare(b.bookName||'')||Number(a.bookPage)-Number(b.bookPage)||Number(a.bookNumber)-Number(b.bookNumber));$('list').innerHTML=rows.length?rows.map(q=>`<article class="card"><div class="muted">${esc([q.grade,q.subject,q.unit,q.topic,q.difficulty].join(' · '))} · ${q.draft?'PDF 초안':q.visibility==='public'?'공개':'비공개'}</div>${problemBody(q,true)}<p class="muted">${esc(source(q))}</p><div class="actions">${btn('detail-'+q.id,'상세')}${own(q)?btn('edit-'+q.id,'수정')+btn('delete-'+q.id,'삭제','danger'):''}${btn('clone-'+q.id,'복제')}</div></article>`).join(''):'<p>검색 조건에 맞는 문제가 없습니다.</p>';rows.forEach(q=>{click('detail-'+q.id,()=>detail(q.id,pub));click('clone-'+q.id,async()=>{const src=db.questions[q.id];if(!accessible(src))throw Error('이 문제는 복제할 수 없습니다.');const answer=await readAnswer(q.id);const key=id();await commit(d=>{d.questions[key]={...src,id:key,ownerId:uid,visibility:'private',createdAt:now(),updatedAt:now()};d.questionAnswers[key]={...answer,ownerId:uid}});bank(false);msg('개인 문제은행에 복제되었습니다.')});if(own(q)){click('edit-'+q.id,()=>editor(q.id));click('delete-'+q.id,async()=>{if(!own(db.questions[q.id]))throw Error('권한이 없습니다.');if(confirm('문제를 삭제할까요?')){await commit(d=>{d.questions[q.id].deleted=true;d.questions[q.id].updatedAt=now()});bank(pub,draftsOnly);msg('문제가 삭제되었습니다.')}})}})}submit('search',f=>draw(getFilters(f),val(f,'keyword')));draw()}
function normalizeMathGlyphs(value){
  return String(value??'')
    .replace(/[\u{1D400}-\u{1D7FF}]/gu,character=>character.normalize('NFKC'))
    .replace(/[⁄∕／]/g,'/');
}

function mathProblemText(value){
  const text=normalizeMathGlyphs(value);
  const pattern=/(?<![A-Za-z0-9./])(?:([−-]?(?:\d+(?:\.\d+)?[A-Za-z]?|[A-Za-z]))\/([−-]?(?:\d+(?:\.\d+)?[A-Za-z]?|[A-Za-z]))(?![A-Za-z0-9./])|([A-Za-z]|\d+(?:\.\d+)?)\^([−-]?\d+)(?![A-Za-z0-9])|√(\d+(?:\.\d+)?|[A-Za-z])(?![A-Za-z0-9]))/gu;
  let html='', position=0;
  const atom=part=>{
    const tag=/^[A-Za-z]$/.test(part)?'mi':/^[−-]?\d+(?:\.\d+)?$/.test(part)?'mn':'mtext';
    return '<'+tag+'>'+esc(part)+'</'+tag+'>';
  };
  for(const token of text.matchAll(pattern)){
    const [,numerator,denominator,base,exponent,root]=token;
    html+=esc(text.slice(position,token.index));
    if(numerator)html+='<math><mfrac>'+atom(numerator)+atom(denominator)+'</mfrac></math>';
    else if(base)html+='<math><msup>'+atom(base)+atom(exponent)+'</msup></math>';
    else html+='<math><msqrt>'+atom(root)+'</msqrt></math>';
    position=token.index+token[0].length;
  }
  return '<span class="math-copy">'+html+esc(text.slice(position))+'</span>';
}

function useOriginalProblemImage(question){
  return !!question.imagePath&&(question.preferImage??question.draft===true);
}

function problemBody(question,heading=false){
  const picture=image(question);
  const text=String(question.text??'').trim();
  if(picture&&useOriginalProblemImage(question)){
    return picture+(text?'<details><summary>문제 텍스트 보기</summary><p>'+mathProblemText(text)+'</p></details>':'');
  }
  const description=mathProblemText(text||'이미지 문제');
  return (heading?'<h2>'+description+'</h2>':'<p>'+description+'</p>')+picture;
}

function preservePdfSuperscripts(fragments){
  const consumed=new Set();
  for(const [index,exponent] of fragments.entries()){
    if(!/^\d{1,3}$/.test(exponent.value))continue;
    const base=fragments.find((part,partIndex)=>{
      if(partIndex===index||consumed.has(partIndex)||!/[A-Za-z0-9)]$/.test(part.value))return false;
      const rise=part.y-exponent.y, gap=exponent.x-(part.x+part.width);
      return exponent.height<part.height*0.85&&rise>part.height*0.16&&rise<part.height*0.76&&
        gap>-part.height*0.17&&gap<part.height*0.24;
    });
    if(!base)continue;
    base.value+=exponent.value.replace(/\d/g,digit=>'⁰¹²³⁴⁵⁶⁷⁸⁹'[Number(digit)]);
    base.width=Math.max(base.width,exponent.x+exponent.width-base.x);
    consumed.add(index);
  }
  return fragments.filter((_,index)=>!consumed.has(index));
}

function optionImage(option,index){
  const source=option?.imagePath;
  if(!/^data:image\/(jpeg|png|webp);base64,/.test(source||''))return '';
  const alt=Number.isInteger(index)?'보기 '+(index+1)+' 그림':'정답 보기 그림';
  return `<img class="option-image" src="${esc(source)}" alt="${alt}" width="240">`;
}

function renderOptions(options){
  if(!options?.length)return '';
  return `<ol>${options.map((option,index)=>
    `<li>${mathProblemText(option.text)}${optionImage(option,index)}</li>`).join('')}</ol>`;
}

function detail(key,pub){const q=db.questions[key];if(!accessible(q))throw Error('현재 이용할 수 없는 문제입니다.');const a=db.questionAnswers[key];show(`<h1>문제 상세</h1><article class="card">${problemBody(q)}<p class="muted">${esc(source(q))}</p>${renderOptions(q.options)}${own(q)?`<p>정답: ${esc(answerText(q,a))}</p><p>해설: ${esc(a.explanation)}</p>${image({imagePath:a.explanationImage})}`:''}</article>${btn('back','목록으로')}`);click('back',()=>bank(pub))}
// 이미지 크기와 실제 파일 헤더를 검사하고 미리보기 생성
async function readImage(file){if(!file)return null;if(file.size>5*1024*1024)throw Error('이미지 용량은 최대 5MB까지 가능합니다.');const b=new Uint8Array(await file.slice(0,12).arrayBuffer());const jpg=b[0]===255&&b[1]===216&&b[2]===255,png=[137,80,78,71,13,10,26,10].every((v,i)=>b[i]===v),webp=String.fromCharCode(...b.slice(0,4))==='RIFF'&&String.fromCharCode(...b.slice(8,12))==='WEBP';if(!((jpg&&file.type==='image/jpeg')||(png&&file.type==='image/png')||(webp&&file.type==='image/webp')))throw Error('JPG, PNG, WebP 이미지 파일만 등록할 수 있습니다.');const data=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=()=>reject(Error('이미지를 읽지 못했습니다.'));r.readAsDataURL(file)});await new Promise((resolve,reject)=>{const im=new Image();im.onload=resolve;im.onerror=()=>reject(Error('올바른 이미지 파일이 아닙니다.'));im.src=data});return data}
let closeProblemCamera;

function openProblemCamera(onPhoto,openNativePicker){
  if(closeProblemCamera)return;
  const dialog=document.createElement('dialog');
  dialog.className='camera-dialog';
  dialog.setAttribute('aria-label','문제 사진 촬영');
  dialog.innerHTML=`
    <p role="status">카메라를 여는 중입니다.</p>
    <video autoplay muted playsinline hidden></video>
    <div class="actions">
      <button type="button" data-shot disabled>촬영</button>
      <button type="button" class="secondary" data-native hidden>기기 카메라 사용</button>
      <button type="button" class="secondary" data-close>닫기</button>
    </div>`;
  const status=dialog.querySelector('p'), video=dialog.querySelector('video');
  const shot=dialog.querySelector('[data-shot]'), nativePicker=dialog.querySelector('[data-native]');
  let stream, closed=false;
  function stop(){
    stream?.getTracks().forEach(track=>track.stop());
    video.srcObject=null;
  }
  function close(){
    if(closed)return;
    closed=true;
    stop();
    closeProblemCamera=null;
    dialog.remove();
  }
  closeProblemCamera=close;
  dialog.addEventListener('close',close,{once:true});
  dialog.querySelector('[data-close]').onclick=()=>dialog.close();
  nativePicker.onclick=()=>{dialog.close();openNativePicker();};
  shot.onclick=guard(async()=>{
    if(!video.videoWidth||!video.videoHeight)return;
    shot.disabled=true;
    const canvas=document.createElement('canvas');
    const scale=Math.min(1,2000/Math.max(video.videoWidth,video.videoHeight));
    canvas.width=Math.max(1,Math.round(video.videoWidth*scale));
    canvas.height=Math.max(1,Math.round(video.videoHeight*scale));
    canvas.getContext('2d').drawImage(video,0,0,canvas.width,canvas.height);
    const photo=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.9));
    if(closed||!dialog.open)return;
    if(!photo){shot.disabled=false;status.textContent='사진을 만들지 못했습니다. 다시 촬영해 주세요.';return;}
    close();
    await onPhoto(new File([photo],'problem-photo.jpg',{type:'image/jpeg'}));
  });
  screen.append(dialog);
  dialog.showModal();
  video.onloadeddata=()=>{
    shot.disabled=false;
    status.textContent='문제가 화면에 들어오도록 맞춘 뒤 촬영을 누르세요.';
  };

  async function startCamera(){
    try{
      if(!navigator.mediaDevices?.getUserMedia){
        throw Error('이 브라우저에서는 카메라를 직접 열 수 없습니다. HTTPS 주소나 일반 브라우저에서 열어 주세요.');
      }
      const camera=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false});
      if(closed||!dialog.open){camera.getTracks().forEach(track=>track.stop());return;}
      stream=camera;
      video.hidden=false;
      video.srcObject=stream;
      await video.play();
    }catch(error){
      if(closed||!dialog.open)return;
      stop();
      video.hidden=true;
      shot.disabled=true;
      nativePicker.hidden=false;
      const cameraErrors={
        NotAllowedError:'카메라 권한이 차단되었습니다. 브라우저에서 이 사이트의 카메라 사용을 허용해 주세요.',
        NotFoundError:'연결된 카메라를 찾지 못했습니다.',
        NotReadableError:'카메라를 열 수 없습니다. 다른 앱에서 카메라를 사용 중인지 확인해 주세요.'
      };
      status.textContent=cameraErrors[error.name]||error.message||'카메라를 열 수 없습니다.';
    }
  }
  void startCamera();
}

const PDFJS_ROOT='https://cdn.jsdelivr.net/npm/pdfjs-dist@5.4.624';
let closePdfImport;

function cropPdfCanvas(source,area){
  const cropped=document.createElement('canvas');
  cropped.width=Math.max(1,Math.round(area.width));
  cropped.height=Math.max(1,Math.round(area.height));
  cropped.getContext('2d').drawImage(source,area.x,area.y,area.width,area.height,0,0,cropped.width,cropped.height);
  return cropped;
}

function pdfTextInArea(items,viewport,area){
  const fragments=[];
  for(const item of items){
    const value=normalizeMathGlyphs(item.str).trim();
    if(!value)continue;
    const [x,baseline]=viewport.convertToViewportPoint(item.transform[4],item.transform[5]);
    const height=Math.max(item.height*viewport.scale,1);
    const width=Math.max(item.width*viewport.scale,1);
    if(x+width/2<area.x||x+width/2>area.x+area.width||baseline-height/2<area.y||baseline-height/2>area.y+area.height)continue;
    fragments.push({value,x,y:baseline,height,width});
  }
  const textFragments=preservePdfSuperscripts(fragments);
  textFragments.sort((a,b)=>a.y-b.y||a.x-b.x);
  const lines=[];
  for(const fragment of textFragments){
    const line=lines.at(-1);
    if(line&&Math.abs(line.y-fragment.y)<Math.max(3,fragment.height*0.3))line.entries.push(fragment);
    else lines.push({y:fragment.y,entries:[fragment]});
  }
  return {
    text:lines.map(line=>line.entries.sort((a,b)=>a.x-b.x).map(entry=>entry.value).join(' ')).join('\n'),
    words:textFragments.map(item=>({text:item.value,x:item.x,y:item.y-item.height,width:item.width,height:item.height})),
    markers:fragments.filter(item=>/^[①②③④⑤]$/.test(item.value)).map(item=>({
      number:'①②③④⑤'.indexOf(item.value)+1,
      x:item.x-area.x,y:item.y-item.height-area.y,height:item.height
    }))
  };
}

function pdfChoiceAreas(markers,width,height){
  if(markers.length!==5)return null;
  const groups=[];
  for(const marker of [...markers].sort((a,b)=>a.y-b.y||a.x-b.x)){
    const row=groups.at(-1);
    if(row&&Math.abs(row[0].y-marker.y)<=Math.max(marker.height*0.65,12))row.push(marker);
    else groups.push([marker]);
  }
  const ordered=groups.flatMap(row=>row.sort((a,b)=>a.x-b.x));
  if(ordered.some((marker,index)=>marker.number!==index+1))return null;
  const areas=[];
  for(const [rowIndex,row] of groups.entries()){
    const top=Math.max(0,Math.floor(Math.min(...row.map(item=>item.y))-5));
    const nextRow=groups[rowIndex+1];
    const bottom=nextRow?Math.max(0,Math.floor(Math.min(...nextRow.map(item=>item.y))-5)):height;
    for(const [column,marker] of row.entries()){
      const left=Math.max(0,Math.floor(marker.x-5));
      const right=row[column+1]?Math.floor(row[column+1].x-5):width;
      if(right-left<45||bottom-top<35)return null;
      areas.push({x:left,y:top,width:right-left,height:bottom-top});
    }
  }
  return areas;
}

async function readPdfProblem(canvas,items,viewport,area){
  const crop=cropPdfCanvas(canvas,area);
  const imagePath=crop.toDataURL('image/jpeg',0.91);
  let {text,markers}=pdfTextInArea(items,viewport,area);
  let confidence=100;
  if(text.replace(/\s/g,'').length<12){
    try{
      const recognized=await readPhotoText(imagePath,true);
      text=recognized.text;
      markers=recognized.markers;
      confidence=recognized.confidence;
    }catch{
      confidence=0;
    }
  }
  const options=splitOcrChoices(text);
  const areas=pdfChoiceAreas(markers,crop.width,crop.height);
  const diagramLayout=areas?.some(area=>area.height>Math.max(90,markers[0].height*3));
  if(options&&!diagramLayout)return {text:options.stem,options:options.options,imagePath,confidence};
  if(!areas)return {text,imagePath,confidence};
  const firstMarker=text.search(/[①②③④⑤]/u);
  const stem=(firstMarker<0?text:text.slice(0,firstMarker)).trim();
  const stemHeight=areas[0].y;
  return {
    text:options?.stem||stem,
    options:options?.options,
    imagePath:stemHeight>35?cropPdfCanvas(crop,{x:0,y:0,width:crop.width,height:stemHeight}).toDataURL('image/jpeg',0.91):imagePath,
    optionImages:areas.map(bounds=>cropPdfCanvas(crop,bounds).toDataURL('image/jpeg',0.90)),
    confidence
  };
}

function pdfQuestionRegions(words,width,height){
  const candidates=words.filter(word=>/^(?:0?[1-9]|[12]\d|30)[.．)]?$/.test(word.text)&&
    word.y>=height*0.08&&word.y<height*0.95);
  const insideGutter=(word,left,right)=>word.x>=width*left&&word.x<=width*right;
  const left=candidates.filter(word=>insideGutter(word,0.025,0.18));
  const right=candidates.filter(word=>insideGutter(word,0.50,0.65));
  const asAnchors=(items,minCount)=>{
    if(!items.length)return [];
    const xGroups=items.map(word=>items.filter(candidate=>Math.abs(candidate.x-word.x)<width*0.018));
    const ordered=[...xGroups.sort((a,b)=>b.length-a.length)[0]].sort((a,b)=>a.y-b.y);
    return ordered.length>=minCount?ordered:[];
  };
  const leftAnchors=asAnchors(left,2), rightAnchors=asAnchors(right,2);
  const columns=rightAnchors.length?
    [[leftAnchors,0,Math.floor(width/2)],[rightAnchors,Math.floor(width/2),width]]:
    [[leftAnchors,0,width]];
  const ordered=columns.flatMap(([anchors])=>anchors);
  const questionNumber=word=>Number.parseInt(word.text,10);
  if(ordered.length<2||ordered.length>30||
    ordered.some((word,index)=>index>0&&questionNumber(word)!==questionNumber(ordered[index-1])+1))return [];
  return columns.flatMap(([anchors,leftEdge,rightEdge])=>anchors.map((anchor,index)=>{
    const top=Math.max(0,Math.floor(anchor.y-12));
    const bottom=anchors[index+1]?Math.floor(anchors[index+1].y-13):Math.floor(height*0.96);
    const x=Math.max(leftEdge,Math.floor(anchor.x-12));
    return {x,y:top,width:rightEdge-x,height:bottom-top,number:questionNumber(anchor)};
  })).filter(region=>region.width>60&&region.height>35);
}

function pdfDraftFromWords(canvas,area,words){
  const inside=words.filter(word=>{
    const x=word.x+word.width/2,y=word.y+word.height/2;
    return x>=area.x&&x<area.x+area.width&&y>=area.y&&y<area.y+area.height;
  });
  const remainder=inside.filter(word=>!(
    Number.parseInt(word.text,10)===area.number&&Math.abs(word.x-area.x)<22&&Math.abs(word.y-area.y)<24
  ));
  const lines=[];
  for(const word of [...remainder].sort((a,b)=>a.y-b.y||a.x-b.x)){
    const line=lines.at(-1);
    if(line&&Math.abs(line.y-word.y)<Math.max(5,word.height*0.45))line.words.push(word);
    else lines.push({y:word.y,words:[word]});
  }
  const text=lines.map(line=>line.words.sort((a,b)=>a.x-b.x).map(word=>word.text).join(' ')).join('\n');
  const options=splitOcrChoices(text);
  const crop=cropPdfCanvas(canvas,area);
  const markers=remainder.filter(word=>/^[①②③④⑤]/u.test(word.text)).map(word=>({
    number:'①②③④⑤'.indexOf(word.text[0])+1,x:word.x-area.x,y:word.y-area.y,height:word.height
  }));
  const optionAreas=pdfChoiceAreas(markers,crop.width,crop.height);
  const separateImages=optionAreas&&(!options||optionAreas.some(bounds=>bounds.height>Math.max(90,markers[0].height*3)));
  return {
    number:area.number,
    text:options?.stem??text,
    options:options?.options,
    imagePath:crop.toDataURL('image/jpeg',0.86),
    optionImages:separateImages?optionAreas.map(bounds=>cropPdfCanvas(crop,bounds).toDataURL('image/jpeg',0.86)):undefined
  };
}

async function extractPdfDrafts(canvas,items,viewport,selection){
  const pageArea={x:0,y:0,width:canvas.width,height:canvas.height};
  if(selection)return [await readPdfProblem(canvas,items,viewport,selection)];
  let {words}=pdfTextInArea(items,viewport,pageArea);
  let regions=pdfQuestionRegions(words,canvas.width,canvas.height);
  if(!regions.length){
    const recognized=await readPhotoText(canvas.toDataURL('image/jpeg',0.92),true,'11');
    words=recognized.words;
    regions=pdfQuestionRegions(words,canvas.width,canvas.height);
  }
  if(!regions.length)throw Error('연속된 문제 번호를 찾지 못했습니다. 페이지를 바꾸거나 문제 하나를 드래그해 초안으로 저장해 주세요.');
  return regions.map(region=>pdfDraftFromWords(canvas,region,words));
}

async function loadPdfDocument(file,fingerprint=false){
  if(!/\.pdf$/i.test(file.name)||file.size>30*1024*1024)throw Error('30MB 이하의 PDF 파일을 선택해 주세요.');
  const [engine,data]=await Promise.all([import(PDFJS_ROOT+'/legacy/build/pdf.min.mjs'),file.arrayBuffer()]);
  const hash=fingerprint?Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),
    byte=>byte.toString(16).padStart(2,'0')).join(''):'';
  engine.GlobalWorkerOptions.workerSrc=PDFJS_ROOT+'/legacy/build/pdf.worker.min.mjs';
  return {
    hash,
    task:engine.getDocument({data:new Uint8Array(data),isEvalSupported:false,cMapUrl:PDFJS_ROOT+'/cmaps/',
      cMapPacked:true,standardFontDataUrl:PDFJS_ROOT+'/standard_fonts/',wasmUrl:PDFJS_ROOT+'/wasm/'})
  };
}

async function renderPdfQuestionPage(pdf,pageNumber,canvas){
  const pdfPage=await pdf.getPage(pageNumber);
  try{
    const original=pdfPage.getViewport({scale:1});
    const viewport=pdfPage.getViewport({scale:2200/Math.max(original.width,original.height)});
    canvas.width=Math.ceil(viewport.width);
    canvas.height=Math.ceil(viewport.height);
    await pdfPage.render({canvas,canvasContext:canvas.getContext('2d'),viewport}).promise;
    return {viewport,items:(await pdfPage.getTextContent()).items};
  }finally{pdfPage.cleanup();}
}

function openPdfBatchSetup(){
  const suggested={
    grade:['초1','초2','초3','초4','초5','초6','중1','중2','중3','고1','고2','고3'],
    subject:['국어','수학','과학','영어','사회','역사']
  };
  show('<h1>PDF로 문제 한꺼번에 읽기</h1><form id="pdfBatchForm">'+
    categories.map(([name,label])=>{
      const values=new Set([...(suggested[name]||[]),...all().map(q=>q[name]).filter(Boolean)]);
      return '<label>'+label+'<input name="'+name+'" list="batch-'+name+'" required>'+
        '<datalist id="batch-'+name+'">'+[...values].map(value=>'<option value="'+esc(value)+'"></option>').join('')+
        '</datalist></label>';
    }).join('')+
    '<label>PDF 파일<input type="file" name="pdf" accept=".pdf,application/pdf" required></label>'+
    '<p>각 문제를 비공개 초안으로 저장합니다. 번호를 구분하기 어려운 페이지는 원본 이미지가 담긴 초안 한 개로 저장합니다.</p>'+
    '<p id="pdfBatchProgress" role="status"></p>'+
    '<div class="actions"><button type="submit">PDF 전체를 초안으로 저장</button>'+btn('cancelPdfBatch','돌아가기')+'</div></form>');
  click('cancelPdfBatch',()=>bank(false,true));
  submit('pdfBatchForm',async form=>{
    const file=form.get('pdf');
    if(!file?.size)throw Error('PDF 파일을 선택해 주세요.');
    const metadata=Object.fromEntries(categories.map(([name])=>[name,val(form,name)]));
    if(Object.values(metadata).some(value=>!value))throw Error('학년, 과목, 대단원, 소주제를 입력해 주세요.');
    const importPage=page, owner=uid, progress=$('pdfBatchProgress');
    const active=()=>page===importPage&&uid===owner;
    let task, saved=0, skipped=0;
    const pageImages=[];
    try{
      msg();
      progress.textContent='PDF를 여는 중입니다.';
      const opened=await loadPdfDocument(file,true);
      task=opened.task;
      if(!active())return;
      const pdf=await task.promise;
      const canvas=document.createElement('canvas');
      for(let pageNumber=1;pageNumber<=pdf.numPages;pageNumber++){
        if(!active())return;
        const key='pdf-'+owner+'-'+opened.hash+'-'+pageNumber+'-';
        if(Object.keys(db.questions).some(id=>id.startsWith(key))){
          skipped++;
          continue;
        }
        progress.textContent=pageNumber+' / '+pdf.numPages+'페이지 읽는 중 · '+saved+'개 저장됨';
        const {items,viewport}=await renderPdfQuestionPage(pdf,pageNumber,canvas);
        let drafts;
        try{drafts=await extractPdfDrafts(canvas,items,viewport,null);}
        catch{
          pageImages.push(pageNumber);
          drafts=[{
            text:pdfTextInArea(items,viewport,{x:0,y:0,width:canvas.width,height:canvas.height}).text,
            imagePath:canvas.toDataURL('image/jpeg',0.86),wholePage:true
          }];
        }
        if(!active())return;
        saved+=await savePdfDrafts(drafts,file.name,pageNumber,metadata,key);
      }
      if(!active())return;
      bank(false,true);
      const notes=[];
      if(saved)notes.push('비공개 초안 '+saved+'개를 저장했습니다.');
      if(skipped)notes.push('이미 가져온 '+skipped+'개 페이지는 건너뛰었습니다.');
      if(pageImages.length)notes.push('원본 페이지 이미지로 보관한 쪽: '+pageImages.join(', ')+'쪽.');
      msg(notes.join(' '));
    }catch(error){
      if(!active())return;
      const reason=error.name==='PasswordException'?'암호로 보호된 PDF입니다.':authError(error);
      throw Error((saved?'완료한 '+saved+'개 초안은 저장되어 있습니다. 같은 파일로 이어서 시도할 수 있습니다. ':'')+reason);
    }finally{await task?.destroy().catch(()=>{});}
  });
}

async function savePdfDrafts(drafts,filename,pageNumber,metadata={},keyPrefix=''){
  if(!uid)throw Error('로그인 후 저장해 주세요.');
  const ownerId=uid, time=now();
  let inserted=0;
  await commit(next=>{
    for(const [index,draft] of drafts.entries()){
      const key=keyPrefix?keyPrefix+(draft.wholePage?'page':index+1):id();
      if(next.questions[key])continue;
      const multiple=!!(draft.options||draft.optionImages);
      const options=multiple?Array.from({length:5},(_,i)=>({
        id:id(),text:draft.options?.[i]||'',imagePath:draft.optionImages?.[i]||null
      })):[];
      next.questions[key]={
        id:key,ownerId,draft:true,preferImage:true,visibility:'private',deleted:false,
        grade:metadata.grade??'',subject:metadata.subject??'',unit:metadata.unit??'',topic:metadata.topic??'',difficulty:'',
        type:multiple?'mcq':'short',text:draft.text||'',options,imagePath:draft.imagePath,
        bookName:filename,bookPage:String(pageNumber),bookNumber:draft.wholePage?'페이지 전체':String(draft.number??index+1),
        createdAt:time,updatedAt:time
      };
      next.questionAnswers[key]={ownerId,correctOptionId:null,correctText:null,explanation:'',explanationImage:null};
      inserted++;
    }
  });
  return inserted;
}

function openPdfQuestionImporter(setProblem,setImage,onDraftsSaved){
  if(closePdfImport)return;
  const dialog=document.createElement('dialog');
  dialog.className='pdf-import-dialog';
  dialog.setAttribute('aria-label','PDF에서 문제 가져오기');
  dialog.innerHTML=
    '<h2>PDF에서 문제 가져오기</h2>'+
    '<label>PDF 파일<input type="file" accept=".pdf,application/pdf" data-file></label>'+
    '<label>페이지<select data-page disabled></select></label>'+
    '<p role="status">PDF 파일을 선택해 주세요.</p>'+
    '<div class="pdf-page-preview" hidden><canvas aria-label="PDF 페이지 미리보기"></canvas><div class="pdf-page-selection" hidden></div></div>'+
    '<div class="actions">'+
    '<button type="button" data-import disabled>문제와 보기 읽기</button>'+
    '<button type="button" data-batch disabled>이 페이지 문제를 초안으로 저장</button>'+
    '<button type="button" class="secondary" data-clear disabled>범위 지우기</button>'+
    '<button type="button" class="secondary" data-close>닫기</button>'+
    '</div>'+
    '<label>자른 그림 넣을 곳<select data-target><option value="question">문제 이미지</option>'+
    Array.from({length:5},(_,i)=>'<option value="'+i+'">보기 '+(i+1)+'</option>').join('')+
    '</select></label><button type="button" class="secondary" data-attach disabled>선택 범위 그림 넣기</button>';
  const fileInput=dialog.querySelector('[data-file]'), pagePicker=dialog.querySelector('[data-page]');
  const status=dialog.querySelector('[role=status]'), preview=dialog.querySelector('.pdf-page-preview');
  const canvas=dialog.querySelector('canvas'), selectionBox=dialog.querySelector('.pdf-page-selection');
  const importButton=dialog.querySelector('[data-import]'), clearButton=dialog.querySelector('[data-clear]');
  const batchButton=dialog.querySelector('[data-batch]');
  const attach=dialog.querySelector('[data-attach]'), target=dialog.querySelector('[data-target]');
  let pdfTask, pdf, viewport, items, selection, dragStart, filename;
  let busy=false, closed=false, pageReady=false;

  function controls(){
    fileInput.disabled=busy;
    pagePicker.disabled=busy||!pdf;
    importButton.disabled=busy||!pageReady;
    batchButton.disabled=busy||!pageReady;
    batchButton.textContent=selection?'선택 범위를 초안으로 저장':'이 페이지 문제를 초안으로 저장';
    clearButton.disabled=busy||!selection;
    attach.disabled=busy||!selection;
  }
  function close(){
    if(closed)return;
    closed=true;
    closePdfImport=null;
    dialog.remove();
    void pdfTask?.destroy().catch(()=>{});
  }
  closePdfImport=close;
  dialog.addEventListener('close',close,{once:true});
  dialog.querySelector('[data-close]').onclick=()=>dialog.close();
  screen.append(dialog);
  dialog.showModal();

  function updateSelection(area){
    selection=area;
    selectionBox.hidden=!area;
    if(area){
      selectionBox.style.left=area.x/canvas.width*100+'%';
      selectionBox.style.top=area.y/canvas.height*100+'%';
      selectionBox.style.width=area.width/canvas.width*100+'%';
      selectionBox.style.height=area.height/canvas.height*100+'%';
    }
    controls();
  }
  function pointerPosition(event){
    const rect=canvas.getBoundingClientRect();
    return {
      x:Math.max(0,Math.min(canvas.width,(event.clientX-rect.left)*canvas.width/rect.width)),
      y:Math.max(0,Math.min(canvas.height,(event.clientY-rect.top)*canvas.height/rect.height))
    };
  }
  canvas.onpointerdown=event=>{
    if(!pageReady||busy||event.button!==0)return;
    dragStart=pointerPosition(event);
    canvas.setPointerCapture(event.pointerId);
    updateSelection(null);
  };
  canvas.onpointermove=event=>{
    if(!dragStart)return;
    const end=pointerPosition(event);
    updateSelection({
      x:Math.min(dragStart.x,end.x),y:Math.min(dragStart.y,end.y),
      width:Math.abs(dragStart.x-end.x),height:Math.abs(dragStart.y-end.y)
    });
  };
  canvas.onpointerup=event=>{
    canvas.onpointermove(event);
    dragStart=null;
    if(selection&&(selection.width<12||selection.height<12))updateSelection(null);
  };
  canvas.onpointercancel=()=>{dragStart=null;updateSelection(null);};
  clearButton.onclick=()=>updateSelection(null);

  async function renderPage(){
    pageReady=false;
    preview.hidden=true;
    updateSelection(null);
    ({viewport,items}=await renderPdfQuestionPage(pdf,Number(pagePicker.value),canvas));
    if(closed)return;
    pageReady=true;
    preview.hidden=false;
    status.textContent='문제 한 개를 둘러싸도록 드래그해 주세요. 페이지에 문제가 하나면 전체 페이지를 읽을 수 있습니다.';
  }

  async function task(action){
    if(busy)return;
    busy=true;
    controls();
    try{await action();}
    catch(error){if(!closed)status.textContent=error.name==='PasswordException'?'암호로 보호된 PDF입니다. 암호가 없는 파일을 선택해 주세요.':error.message||'PDF를 처리하지 못했습니다.';}
    finally{busy=false;if(!closed)controls();}
  }

  fileInput.onchange=()=>task(async()=>{
    const file=fileInput.files[0];
    if(!file)return;
    fileInput.value='';
    if(!/\.pdf$/i.test(file.name)||file.size>30*1024*1024)throw Error('30MB 이하의 PDF 파일을 선택해 주세요.');
    await pdfTask?.destroy();
    pdf=null;
    pageReady=false;
    preview.hidden=true;
    updateSelection(null);
    status.textContent='PDF를 여는 중입니다.';
    const opened=await loadPdfDocument(file);
    if(closed){await opened.task.destroy();return;}
    pdfTask=opened.task;
    pdf=await pdfTask.promise;
    filename=file.name;
    if(closed)return;
    pagePicker.replaceChildren(...Array.from({length:pdf.numPages},(_,i)=>new Option((i+1)+'페이지',String(i+1))));
    await renderPage();
  });
  pagePicker.onchange=()=>task(renderPage);
  importButton.onclick=()=>task(async()=>{
    const area=selection??{x:0,y:0,width:canvas.width,height:canvas.height};
    status.textContent='문제와 보기를 읽는 중입니다.';
    const result=await readPdfProblem(canvas,items,viewport,area);
    if(closed)return;
    if(setProblem(result))close();
    else status.textContent='가져오기를 취소했습니다.';
  });
  batchButton.onclick=()=>task(async()=>{
    const pageNumber=Number(pagePicker.value);
    status.textContent='문제 번호와 영역을 읽는 중입니다.';
    const drafts=await extractPdfDrafts(canvas,items,viewport,selection);
    if(closed)return;
    status.textContent=drafts.length+'개 문제를 비공개 초안으로 저장하는 중입니다.';
    await savePdfDrafts(drafts,filename,pageNumber);
    if(closed)return;
    close();
    onDraftsSaved(drafts.length);
  });
  attach.onclick=()=>task(async()=>{
    if(!selection)return;
    const source=cropPdfCanvas(canvas,selection).toDataURL('image/jpeg',0.91);
    if(setImage(target.value,source)){
      status.textContent='선택한 그림을 첨부했습니다. 같은 페이지에서 다른 그림도 선택할 수 있습니다.';
      updateSelection(null);
    }
  });
}

function splitOcrChoices(text){
  // Circled markers may appear inline, while ordinary markers must start a line.
  const markers=[...text.matchAll(/([①②③④⑤])|^[ \t]*(?:[（(]([1-5])[）)]|([1-5])[）)]|([1-5])[.．、:：](?=[ \t\r\n]))/gm)];
  const numbers=markers.map(match=>match[1]?'①②③④⑤'.indexOf(match[1])+1:Number(match[2]||match[3]||match[4]));
  if(numbers.length!==5||numbers.some((number,index)=>number!==index+1))return null;
  const stem=text.slice(0,markers[0].index).trim();
  const options=markers.map((match,index)=>
    text.slice(match.index+match[0].length,markers[index+1]?.index).trim().replace(/\s*\r?\n\s*/g,' ')
  );
  return stem&&options.every(Boolean)?{stem,options}:null;
}

function editor(key){const q=key?db.questions[key]:{};if(key&&!own(q))throw Error('본인이 등록한 문제만 수정할 수 있습니다.');const a=db.questionAnswers[key]||{};let pic=q.imagePath||null,exPic=a.explanationImage||null,pending=false,invalid=false,exInvalid=false,scanSource=null;
const optionImages=Array.from({length:5},(_,i)=>q.options?.[i]?.imagePath||null);
show(`<h1>문제 ${key?'수정':'등록'}</h1><form id="edit" novalidate>${filters(true,q)}${select('type','문제 유형',[['mcq','객관식'],['short','주관식']],q.type||'mcq')}<label>문제 등록 방식<select id="scanMode"><option value="original">첨부파일 그대로 사용</option><option value="scan">사진에서 글자 추출</option><option value="pdf">PDF 파일 읽기</option></select></label><div id="pdfImportTools" class="actions" hidden>${btn('openPdfImport','PDF 파일 선택')}</div><p>문제 이미지</p><button type="button" id="chooseProblemImage" class="secondary" aria-expanded="false" aria-controls="problemImageOptions">파일 선택</button><div id="problemImageOptions" class="actions" hidden>${btn('pickProblemFile','파일에서 선택')}${btn('takeProblemPhoto','카메라로 촬영')}</div><input id="file" type="file" accept="image/jpeg,image/png,image/webp" hidden><input id="camera" type="file" accept="image/jpeg,image/png,image/webp" capture="environment" hidden><div id="scanPanel" hidden><p>사진에서 읽은 글은 문제 내용에 들어갑니다. 객관식은 보기 번호를 읽어 보기 칸을 채웁니다.</p><div id="scanPreview"></div>${btn('analyze','글자 추출')}${btn('keepOriginal','원본 이미지 사용')}</div><div id="preview">${image({imagePath:pic})}</div>${btn('remove','이미지 제거')}<div class="actions" id="mathTools" aria-label="수학 기호 입력">
  ${['x','y','²','³','−','×','÷','≤','≥','π','√','1/2'].map(symbol=>
    `<button type="button" class="secondary" data-symbol="${symbol}">${symbol==='1/2'?'분수':symbol}</button>`
  ).join('')}
</div><label>문제 내용<textarea name="text">${esc(q.text)}</textarea></label><label><input id="preferProblemImage" name="preferImage" type="checkbox"${useOriginalProblemImage(q)?' checked':''}> 문제를 풀 때 원본 이미지를 먼저 표시</label><div id="mcq">${optionImages.map((source,i)=>`<div class="option-editor">
  ${field('o'+i,'보기 '+(i+1),q.options?.[i]?.text)}
  <label>보기 ${i+1} 이미지<input id="option-image-${i}" type="file" accept="image/jpeg,image/png,image/webp"></label>
  <div id="option-preview-${i}">${optionImage({imagePath:source},i)}</div>
  <button type="button" class="secondary" id="option-remove-${i}"${source?'':' hidden'}>보기 ${i+1} 이미지 삭제</button>
</div>`).join('')}${select('correct','정답 보기',[['','선택'],...Array.from({length:5},(_,i)=>[String(i),String(i+1)+'번'])],String(q.options?.findIndex(o=>o.id===a.correctOptionId)??-1))}</div><div id="short">${field('shortAnswer','단답형 정답',a.correctText)}</div><label>해설 (선택)<textarea name="explanation">${esc(a.explanation)}</textarea></label><label>해설 이미지 파일 선택<input id="exFile" type="file" accept="image/jpeg,image/png,image/webp"></label><label>해설 카메라 촬영<input id="exCamera" type="file" accept="image/jpeg,image/png,image/webp" capture="environment"></label><div id="exPreview">${image({imagePath:exPic})}</div>${btn('exRemove','해설 이미지 제거')}<h2>기타사항 (선택)</h2>${field('bookName','문제집명',q.bookName)}${field('bookPage','쪽수',q.bookPage)}${field('bookNumber','번호',q.bookNumber)}${select('visibility','공개 여부' ,[['private','비공개'],['public','공개']],q.visibility||'private')}<div class="actions"><button type="submit">저장</button>${btn('cancel','취소')}</div></form>`);const type=$('edit').elements.type;function toggle(){$('mcq').hidden=type.value!=='mcq';$('short').hidden=type.value!=='short'}type.onchange=toggle;toggle();const editorPage=page;const active=()=>page===editorPage;
const editForm=$('edit');
let mathField=editForm.elements.text;
editForm.addEventListener('focusin',event=>{
  const input=event.target;
  if(/^(?:text|o[0-4]|shortAnswer|explanation)$/.test(input.name||''))mathField=input;
});
$('mathTools').addEventListener('click',event=>{
  const symbol=event.target.closest('button[data-symbol]')?.dataset.symbol;
  if(!symbol)return;
  if(mathField.closest('[hidden]'))mathField=editForm.elements.text;
  mathField.setRangeText(symbol,mathField.selectionStart,mathField.selectionEnd,'end');
  mathField.focus();
});
const mode=$('scanMode');mode.onchange=()=>{
  $('scanPanel').hidden=mode.value!=='scan';
  $('pdfImportTools').hidden=mode.value!=='pdf';
};
function attachPdfEditorImage(target,source,confirmReplace=true){
  if(target==='question'){
    if(confirmReplace&&pic&&!confirm('기존 문제 이미지를 선택한 PDF 영역으로 바꿀까요?'))return false;
    pic=source;
    invalid=false;
    $('preview').innerHTML=image({imagePath:pic});
    return true;
  }
  const index=Number(target);
  if(confirmReplace&&optionImages[index]&&!confirm('기존 보기 이미지를 선택한 PDF 영역으로 바꿀까요?'))return false;
  type.value='mcq';
  toggle();
  optionImages[index]=source;
  $('option-preview-'+index).innerHTML=optionImage({imagePath:source},index);
  $('option-remove-'+index).hidden=false;
  $('edit').elements.correct.value='';
  return true;
}
click('openPdfImport',()=>{
  if(pending)return;
  openPdfQuestionImporter(result=>{
    if(!active())return false;
    const fields=$('edit').elements;
    const hasChoices=!!(result.options||result.optionImages);
    const overwritesChoices=hasChoices&&optionImages.some((source,i)=>source||fields['o'+i].value.trim());
    if((pic||(result.text&&fields.text.value.trim())||overwritesChoices)&&
      !confirm('기존 문제 내용이나 이미지를 PDF에서 가져온 내용으로 바꿀까요?'))return false;
    if(result.text)fields.text.value=result.text;
    attachPdfEditorImage('question',result.imagePath,false);
    $('preferProblemImage').checked=true;
    if(hasChoices){
      type.value='mcq';
      toggle();
      for(let i=0;i<5;i++){
        fields['o'+i].value=result.options?.[i]||'';
        const source=result.optionImages?.[i];
        if(source)attachPdfEditorImage(String(i),source,false);
        else{
          optionImages[i]=null;
          $('option-preview-'+i).innerHTML='';
          $('option-remove-'+i).hidden=true;
        }
      }
      fields.correct.value='';
    }
    let message=hasChoices?'PDF의 문제 내용과 보기 5개를 가져왔습니다.':'PDF에서 읽은 내용과 선택 영역의 이미지를 가져왔습니다.';
    if(result.confidence<75)message+=' 인식된 글을 원본과 비교해 주세요.';
    msg(message);
    return true;
  },(target,source)=>active()&&attachPdfEditorImage(target,source),count=>{
    if(!active())return;
    bank(false,true);
    msg('PDF 문제 '+count+'개를 비공개 초안으로 저장했습니다. 수정에서 내용과 정답을 확인해 주세요.');
  });
});
click('keepOriginal',()=>{if(pending||!scanSource)return;pic=scanSource;invalid=false;$('preview').innerHTML=image({imagePath:pic});msg('원본 이미지로 설정했습니다.')});click('analyze',async()=>{
  if(pending)return;
  if(!scanSource)throw Error('먼저 문제 사진을 선택해 주세요.');
  const textField=$('edit').elements.text;
  const extractButton=$('analyze');
  pending=true;
  extractButton.disabled=true;
  try{
    msg('사진에서 글자를 읽는 중입니다.');
    const {text, confidence}=await readPhotoText(scanSource);
    if(!active())return;
    if(!text)throw Error('읽을 수 있는 글자를 찾지 못했습니다. 글자가 선명하게 보이도록 다시 촬영해 주세요.');
    const choices=type.value==='mcq'?splitOcrChoices(text):null;
    const form=$('edit').elements;
    const optionFields=choices?choices.options.map((_,i)=>form['o'+i]):[];
    const replacesOptions=optionFields.some((field,i)=>field.value.trim()&&field.value!==choices.options[i]);
    if(textField.value.trim()||replacesOptions){
      const prompt=choices?'기존 문제 내용과 보기를 추출한 내용으로 바꿀까요?':'기존 문제 내용을 추출한 내용으로 바꿀까요?';
      if(!confirm(prompt))return;
    }
    textField.value=choices?.stem??text;
    if(choices){
      const changed=optionFields.some((field,i)=>field.value!==choices.options[i]);
      optionFields.forEach((field,i)=>{field.value=choices.options[i];});
      if(changed)form.correct.value='';
    }
    invalid=false;
    const review=confidence<75?' 일부 글자가 정확하지 않을 수 있으니 원본과 비교해 주세요.':' 저장하기 전에 원본과 비교해 주세요.';
    const status=choices?'문제 내용과 보기 5개를 채웠습니다.':type.value==='mcq'?'보기 5개를 구분하지 못해 읽은 글을 문제 내용에 넣었습니다.':'문제 내용을 채웠습니다.';
    msg(status+review);
  }finally{
    pending=false;
    extractButton.disabled=false;
  }
});
click('cancel',returnFromEditor);
const imageOptions=$('problemImageOptions'), chooseImage=$('chooseProblemImage');
function showImageOptions(open){
  imageOptions.hidden=!open;
  chooseImage.setAttribute('aria-expanded',String(open));
}
click('chooseProblemImage',()=>{if(!pending)showImageOptions(imageOptions.hidden);});
click('pickProblemFile',()=>{if(!pending)$('file').click();});
click('takeProblemPhoto',()=>{if(!pending)openProblemCamera(acceptProblemImage,()=>$('camera').click());});
click('remove',()=>{if(pending)return;pic=null;scanSource=null;invalid=false;$('scanPreview').innerHTML='';$('file').value=$('camera').value='';$('preview').innerHTML='';msg()});async function acceptProblemImage(file){
  if(pending||!file)return;
  showImageOptions(false);
  chooseImage.focus();
  pending=true;
  invalid=true;
  try{
    const data=await readImage(file);
    if(!active())return;
    scanSource=data;
    if(mode.value==='scan'){
      $('scanPreview').innerHTML=image({imagePath:data});
      msg('글자 추출 또는 원본 이미지 사용을 선택해 주세요.');
    }else{
      pic=data;
      invalid=false;
      $('preview').innerHTML=image({imagePath:pic});
      msg();
    }
  }finally{pending=false;}
}
for(const name of ['file','camera']){
  const input=$(name);
  input.onchange=guard(async()=>{
    try{await acceptProblemImage(input.files[0]);}
    finally{input.value='';}
  });
}
for(const [i] of optionImages.entries()){
  const input=$('option-image-'+i), preview=$('option-preview-'+i), remove=$('option-remove-'+i);
  input.onchange=guard(async()=>{
    const file=input.files[0];
    input.value='';
    if(pending||!file)return;
    pending=true;
    try{
      const source=await readImage(file);
      if(!active())return;
      optionImages[i]=source;
      preview.innerHTML=optionImage({imagePath:source},i);
      remove.hidden=false;
      msg();
    }finally{pending=false;}
  });
  remove.onclick=()=>{
    if(pending)return;
    optionImages[i]=null;
    preview.innerHTML='';
    remove.hidden=true;
    input.focus();
  };
}
// 해설 이미지도 문제 이미지와 동일하게 검증한다.
click('exRemove',()=>{if(pending)return;exPic=null;exInvalid=false;$('exPreview').innerHTML='';msg()});for(const n of ['exFile','exCamera'])$(n).onchange=guard(async()=>{if(pending)return;const file=$(n).files[0];if(!file)return;pending=true;exInvalid=true;try{exPic=await readImage(file);exInvalid=false;$('exPreview').innerHTML=image({imagePath:exPic});msg()}finally{pending=false;if($(n))$(n).value=''}});submit('edit',async f=>{if(pending||invalid||exInvalid)throw Error('유효한 이미지 선택을 완료해 주세요.');if(key&&!own(db.questions[key]))throw Error('권한이 없습니다.');const fs=getFilters(f);for(const [k,t] of [...categories,['difficulty','난이도']])if(!fs[k])throw Error(t+'을(를) 입력하거나 선택해 주세요.');const text=val(f,'text');if(!text&&!pic)throw Error('문제 내용 또는 이미지를 등록해 주세요.');const mc=val(f,'type')==='mcq',options=mc?Array.from({length:5},(_,i)=>({id:q.options?.[i]?.id||id(),text:val(f,'o'+i),imagePath:optionImages[i]})):[];if(mc&&options.some(o=>!o.text&&!o.imagePath))throw Error('보기 1~5에 글이나 이미지를 각각 넣어 주세요.');if(mc&&!options[val(f,'correct')])throw Error('정답을 하나 선택해 주세요.');if(!mc&&!val(f,'shortAnswer'))throw Error('주관식 정답을 입력해 주세요.');const k=key||id(),ownerId=q.ownerId||uid;await commit(d=>{d.questions[k]={id:k,ownerId,...fs,type:mc?'mcq':'short',text,options,bookName:val(f,'bookName'),bookPage:val(f,'bookPage'),bookNumber:val(f,'bookNumber'),imagePath:pic,preferImage:!!pic&&f.has('preferImage'),visibility:val(f,'visibility'),deleted:false,createdAt:q.createdAt||now(),updatedAt:now()};d.questionAnswers[k]={ownerId,correctOptionId:mc?options[val(f,'correct')].id:null,correctText:mc?null:val(f,'shortAnswer'),explanation:val(f,'explanation'),explanationImage:exPic}});returnFromEditor();msg(key?'문제가 수정되었습니다.':'문제가 등록되었습니다.')})}
// 출제 순서와 정답 비교는 브라우저에서 처리한다.
function shuffle(a){a=[...a];for(let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[a[i],a[j]]=[a[j],a[i]]}return a}
function answerText(q,a){
  if(q.type!=='mcq')return a.correctText;
  const index=q.options.findIndex(option=>option.id===a.correctOptionId);
  const option=q.options[index];
  return option?.text||(option?.imagePath?'그림 보기 '+(index+1):undefined);
}
const normalize=s=>String(s).trim().toLowerCase();
const normalizeSampleAnswer=value=>normalize(value).normalize('NFKC').replace(/\s+/g,'').replace(/[.!?。！？]+$/u,'');
function learning(){const authors=[...new Set(all().filter(q=>!q.draft).map(q=>q.ownerId))];show(`<h1>학습 조건 선택</h1><form id="learn">${filters()}${select('ownerId','문제 제출자 닉네임',[['','전체'],...authors.map(k=>[k,db.users[k]?.nickname||'알 수 없음'])])}${select('count','출제 문제 수',[['5','5문제'],['10','10문제'],['20','20문제']],'5')}<button type="submit">학습 시작</button></form>`);submit('learn',f=>start({...getFilters(f),ownerId:val(f,'ownerId')},Number(val(f,'count'))))}
async function start(filters,count,retry){if(!uid)throw Error('로그인 후 이용할 수 있습니다.');if(!retry&&![5,10,20].includes(count))throw Error('문제 수는 5개, 10개, 20개 중 선택해 주세요.');const qs=retry?[db.questions[retry]].filter(accessible):shuffle(all().filter(q=>!q.draft&&matches(q,filters))).slice(0,count);if(!qs.length)throw Error('선택한 조건에 맞는 문제가 없습니다.');const s={id:id(),userId:uid,filters,questionIds:qs.map(q=>q.id),optionOrders:Object.fromEntries(qs.map(q=>[q.id,shuffle(q.options.map(o=>o.id))])),versions:Object.fromEntries(qs.map(q=>[q.id,q.updatedAt])),requestedCount:count,actualCount:qs.length,status:'active',createdAt:now(),completedAt:null,retry:!!retry};await commit(d=>d.sessions[s.id]=s);run=s.id;quiz();if(qs.length<count)msg('선택한 문제 수보다 등록된 문제가 적어 '+qs.length+'문제만 출제합니다.')}
function quiz(){const s=db.sessions[run];if(!s||s.userId!==uid)return dashboard();const index=s.questionIds.findIndex(k=>!db.attempts[s.id+'_'+k]);if(index<0)return results(s.id);const key=s.questionIds[index],q=db.questions[key];if(!accessible(q)||q.updatedAt!==s.versions[key]){learning();msg('문제 내용 또는 접근 권한이 변경되었습니다. 학습을 다시 시작해 주세요.',true);return}show(`<h1>문제 풀이</h1><p>${index+1} / ${s.actualCount} 문제</p><progress value="${index}" max="${s.actualCount}"></progress><article class="card">${problemBody(q,true)}<p class="muted">문제 제출자: ${esc(db.users[q.ownerId]?.nickname||'알 수 없음')}</p><form id="answer">${q.type==='mcq'?s.optionOrders[key].map((k,i)=>{const option=q.options.find(o=>o.id===k);return `<label class="choice"><input type="radio" name="answer" value="${esc(k)}"><span class="choice-body">${mathProblemText(option.text)}${optionImage(option,i)}</span></label>`;}).join(''):field('answer','답안')}<button type="submit">정답 제출</button></form><div id="feedback" aria-live="polite"></div></article>`);submit('answer',async f=>{const answer=val(f,'answer');if(!answer)throw Error(q.type==='mcq'?'정답이라고 생각하는 보기를 선택해 주세요.':'답안을 입력해 주세요.');const currentPage=page;const result=await grade(s.id,key,answer);if(page!==currentPage)return;$('answer').hidden=true;$('feedback').innerHTML=`<h2 class="${result.isCorrect?'correct':'wrong'}">${result.isCorrect?'정답입니다!':'오답입니다. 오답노트에 저장되었습니다.'}</h2><p>정답: ${esc(result.correctAnswer)}</p>${optionImage({imagePath:result.correctOptionImage})}<p>해설: ${esc(result.explanation||'등록된 해설이 없습니다.')}</p>${image({imagePath:result.explanationImage})}${btn('next',index+1===s.actualCount?'학습 결과':'다음 문제','')}`;click('next',quiz)})}
async function grade(sid,key,answer){const s=db.sessions[sid],q=db.questions[key],ak=sid+'_'+key;if(!s||s.userId!==uid||!s.questionIds.includes(key))throw Error('해당 학습 기록에 접근할 수 없습니다.');if(!accessible(q)||q.updatedAt!==s.versions[key])throw Error('문제 내용 또는 접근 권한이 변경되었습니다. 학습을 다시 시작해 주세요.');const a=await readAnswer(key);const correctOptionImage=q.options.find(o=>o.id===a.correctOptionId)?.imagePath||null;if(db.attempts[ak])return {...db.attempts[ak],correctOptionImage,explanationImage:a.explanationImage||null};if(s.questionIds.find(k=>!db.attempts[sid+'_'+k])!==key)throw Error('출제 순서가 올바르지 않습니다.');if(!answer||(q.type==='mcq'&&!q.options.some(o=>o.id===answer)))throw Error('답안을 확인해 주세요.');const normalizeAnswer=q.ownerId===sampleOwnerId?normalizeSampleAnswer:normalize;const isCorrect=q.type==='mcq'?answer===a.correctOptionId:normalizeAnswer(answer)===normalizeAnswer(a.correctText);const r={userId:uid,sessionId:sid,questionId:key,submittedAnswer:answer,isCorrect,correctAnswer:answerText(q,a),correctOptionImage,explanation:a.explanation,explanationImage:a.explanationImage||null,grade:q.grade,subject:q.subject,unit:q.unit,topic:q.topic,submittedAt:now()};await commit(d=>{const {explanationImage,correctOptionImage,...record}=r;d.attempts[ak]=record;const nk=uid+'_'+key,n=d.wrongNotes[nk];if(!isCorrect)d.wrongNotes[nk]={userId:uid,questionId:key,subject:q.subject,unit:q.unit,topic:q.topic,wrongCount:(n?.wrongCount||0)+1,resolved:false,lastAttemptId:ak,updatedAt:now()};else if(n&&s.retry){n.resolved=true;n.lastAttemptId=ak;n.updatedAt=now()}if(s.questionIds.every(k=>d.attempts[sid+'_'+k])){d.sessions[sid].status='completed';d.sessions[sid].completedAt=now()}});return r}
function results(sid){const rows=Object.values(db.sessions).filter(s=>s.userId===uid&&s.status==='completed'&&(!sid||s.id===sid)).sort((a,b)=>b.completedAt.localeCompare(a.completedAt));show(`<h1>학습 결과</h1>${rows.map(s=>{const correct=s.questionIds.filter(k=>db.attempts[s.id+'_'+k]?.isCorrect).length,score=Math.round(correct/s.actualCount*1000)/10;return `<article class="card"><p class="muted">${esc(new Date(s.completedAt).toLocaleString('ko-KR'))}</p><h2>총점 ${score}점</h2><p>전체 ${s.actualCount}문제 · 정답 ${correct}개 · 오답 ${s.actualCount-correct}개</p><p>정답률 ${score}%</p></article>`}).join('')||'<p>저장된 학습 결과가 없습니다.</p>'}${btn('notes','오답노트 이동')}`);click('notes',notes)}
function notes(){
  const rows=Object.values(db.wrongNotes).filter(n=>n.userId===uid);
  show(`<h1>오답노트</h1><form id="filterNotes">
    ${select('subject','과목',[['','전체'],...[...new Set(rows.map(n=>n.subject))].map(v=>[v,v])])}
    ${select('unit','단원',[['','전체'],...[...new Set(rows.map(n=>n.unit))].map(v=>[v,v])])}
    <div class="actions"><button type="submit">검색</button>${btn('downloadNotesPdf','오답문제 PDF 다운로드')}${btn('downloadNotesAnswersPdf','정답·해설 포함 PDF 다운로드')}</div>
    </form><div id="notesList"></div>`);
  const downloadButtons=[$('downloadNotesPdf'),$('downloadNotesAnswersPdf')];
  let visibleNotes=[], exporting=false;
  function updateDownloadButtons(){
    for(const button of downloadButtons)button.disabled=exporting||visibleNotes.length===0;
  }
  function draw(subject='',unit=''){
    visibleNotes=rows.filter(n=>(!subject||n.subject===subject)&&(!unit||n.unit===unit));
    updateDownloadButtons();
    $('notesList').innerHTML=visibleNotes.map(n=>{
      const q=db.questions[n.questionId],ok=accessible(q);
      return `<article class="card"><p class="muted">${esc(n.subject+' · '+n.unit+' · '+n.topic)}</p>
        ${ok?problemBody(q,true):'<h2>현재 이용할 수 없는 문제입니다.</h2>'}
        <p>반복 오답 ${n.wrongCount}회 · ${n.resolved?'해결 완료':'미해결'}</p>
        ${ok?btn('retry-'+n.questionId,'다시 풀기'):''}</article>`;
    }).join('')||'<p>저장된 오답 문제가 없습니다.</p>';
    for(const n of visibleNotes){
      if(accessible(db.questions[n.questionId]))click('retry-'+n.questionId,()=>start({},1,n.questionId));
    }
  }
  submit('filterNotes',f=>draw(val(f,'subject'),val(f,'unit')));
  async function downloadPdf(includeAnswers){
    if(exporting||!visibleNotes.length)return;
    exporting=true;
    updateDownloadButtons();
    const notesPage=page, userId=uid;
    const entries=visibleNotes.map(note=>{
      const question=db.questions[note.questionId];
      return {note,question:accessible(question)?question:null};
    });
    try{
      msg('PDF를 만드는 중입니다.');
      if(includeAnswers){
        await Promise.all(entries.map(async entry=>{
          if(entry.question)entry.answer=await readAnswer(entry.question.id);
        }));
      }
      if(page!==notesPage||uid!==userId)return;
      const pdf=await buildNotesPdf(entries);
      if(page!==notesPage||uid!==userId)return;
      const date=new Date().toLocaleDateString('sv-SE');
      pdf.save((includeAnswers?'오답노트-정답과해설-':'오답문제-')+date+'.pdf');
      msg('PDF 다운로드를 시작했습니다.');
    }catch(error){
      if(page===notesPage&&uid===userId)throw error;
    }finally{
      exporting=false;
      updateDownloadButtons();
    }
  }
  click('downloadNotesPdf',()=>downloadPdf(false));
  click('downloadNotesAnswersPdf',()=>downloadPdf(true));
  draw();
}

async function buildNotesPdf(entries){
  let jsPDF;
  try{
    ({jsPDF}=await import('https://cdn.jsdelivr.net/npm/jspdf@4.2.1/+esm'));
  }catch{
    throw Error('PDF 기능을 불러오지 못했습니다. 인터넷 연결을 확인하고 다시 시도해 주세요.');
  }
  const pdf=new jsPDF({unit:'mm',format:'a4',compress:true});
  const canvas=document.createElement('canvas');
  canvas.width=1240;
  canvas.height=1754;
  const context=canvas.getContext('2d');
  const margin=80, contentWidth=canvas.width-2*margin, bottom=canvas.height-105;
  const font='"Malgun Gothic", "Apple SD Gothic Neo", sans-serif';
  let y=0, pageNumber=0;

  function finishPage(){
    context.fillStyle='#53657b';
    context.font='22px '+font;
    context.fillText(String(pageNumber),margin,canvas.height-50);
    if(pageNumber>1)pdf.addPage();
    pdf.addImage(canvas.toDataURL('image/jpeg',0.94),'JPEG',0,0,210,297);
  }
  function beginPage(){
    pageNumber++;
    context.fillStyle='#fff';
    context.fillRect(0,0,canvas.width,canvas.height);
    context.fillStyle='#172b46';
    context.font='bold 48px '+font;
    context.fillText('오답노트',margin,125);
    y=205;
  }
  function reserve(height){
    if(y+height<=bottom)return;
    finishPage();
    beginPage();
  }
  function writeText(value,size,bold=false){
    const fontStyle=(bold?'bold ':'')+size+'px '+font;
    const lineHeight=Math.ceil(size*1.45);
    context.font=fontStyle;
    function writeLine(line){
      reserve(lineHeight);
      context.fillStyle='#172b46';
      context.font=fontStyle;
      context.fillText(line,margin,y+size);
      y+=lineHeight;
    }
    for(const paragraph of String(value??'').split(/\r?\n/)){
      let line='';
      for(const character of paragraph){
        if(line&&context.measureText(line+character).width>contentWidth){
          writeLine(line);
          line='';
        }
        line+=character;
      }
      writeLine(line);
    }
  }

  async function writeImage(source){
    if(!/^data:image\/(jpeg|png|webp);base64,/.test(source||''))return;
    const photo=new Image();
    photo.src=source;
    const loaded=await photo.decode().then(()=>true,()=>false);
    if(!loaded){
      writeText('첨부 이미지를 불러올 수 없습니다.',24);
      return;
    }
    const scale=Math.min(contentWidth/photo.naturalWidth,730/photo.naturalHeight,1.5);
    const width=photo.naturalWidth*scale, height=photo.naturalHeight*scale;
    reserve(height+22);
    context.drawImage(photo,margin,y+10,width,height);
    y+=height+22;
  }

  beginPage();
  for(const [index,{note,question,answer}] of entries.entries()){
    reserve(145);
    writeText((index+1)+'. '+[note.subject,note.unit,note.topic].filter(Boolean).join(' / '),28,true);
    if(question&&useOriginalProblemImage(question))await writeImage(question.imagePath);
    else{
      writeText(question?(normalizeMathGlyphs(question.text)||'이미지 문제'):'현재 이용할 수 없는 문제입니다.',32);
      if(question)await writeImage(question.imagePath);
    }
    if(question){
      for(const [i,option] of (question.options||[]).entries()){
        writeText((i+1)+') '+(option.text||'그림 보기'),27);
        await writeImage(option.imagePath);
      }
    }
    if(answer){
      reserve(85);
      const correct=answerText(question,answer)||'등록된 정답이 없습니다.';
      writeText('정답  '+correct,28,true);
      await writeImage(question.options?.find(option=>option.id===answer.correctOptionId)?.imagePath);
      const explanation=answer.explanation?.trim();
      if(explanation)writeText('해설  '+explanation,27);
      else writeText(answer.explanationImage?'해설 이미지':'등록된 해설이 없습니다.',27);
      await writeImage(answer.explanationImage);
    }
    writeText('반복 오답 '+note.wrongCount+'회 / '+(note.resolved?'해결 완료':'미해결'),24);
    y+=34;
  }
  finishPage();
  return pdf;
}
const sampleProblems=[
  {subject:'수학',topic:'분수의 덧셈',text:'1/2 + 1/4의 값은 무엇인가요?',options:['1/4','1/2','3/4','1','3/2'],answer:'3/4',explanation:'1/2을 2/4로 바꾸면 2/4 + 1/4 = 3/4입니다.'},
  {subject:'수학',topic:'원의 넓이',text:'반지름이 3 cm인 원의 넓이를 π를 사용해 구하세요.',answer:'9π cm²',explanation:'원의 넓이는 π × 반지름²이므로 π × 3 × 3 = 9π cm²입니다.'},
  {subject:'과학',topic:'물의 상태 변화',text:'물이 수증기로 상태가 바뀌는 현상은 무엇인가요?',options:['응결','기화','융해','응고','승화'],answer:'기화',explanation:'액체가 기체로 바뀌는 현상을 기화라고 합니다.'},
  {subject:'영어',topic:'현재시제',text:'빈칸에 들어갈 말을 고르세요. She ___ to school every day.',options:['go','goes','going','gone','to go'],answer:'goes',explanation:'현재시제에서 주어가 3인칭 단수 She이므로 go에 -es를 붙입니다.'},
  {subject:'국어',topic:'품사',text:'“아주 빠르게 달린다”에서 ‘아주’의 품사는 무엇인가요?',answer:'부사',explanation:'‘아주’는 뒤의 ‘빠르게’를 꾸며 그 정도를 나타냅니다.'},
  {subject:'사회',topic:'지도 읽기',text:'축척이 1:10,000인 지도에서 두 지점의 거리가 2 cm입니다. 실제 거리는 몇 m인가요?',answer:'200 m',explanation:'2 cm × 10,000 = 20,000 cm이고, 이는 200 m입니다.'},
  {"subject":"국어","topic":"문장 부호","text":"직접 질문하는 문장 끝에 쓰는 문장 부호는 무엇인가요?","answer":"물음표(?)","explanation":"질문을 나타내는 문장 끝에는 물음표를 씁니다."},
  {"subject":"국어","topic":"주어와 서술어","text":"‘고양이가 창가에서 잔다.’에서 주어는 무엇인가요?","answer":"고양이가","explanation":"‘고양이가’는 ‘잔다’라는 행동을 하는 대상을 나타냅니다."},
  {"subject":"국어","topic":"동의어","text":"‘기쁘다’와 뜻이 비슷한 말을 하나 쓰세요.","answer":"즐겁다","explanation":"‘기쁘다’와 ‘즐겁다’는 모두 좋은 감정을 나타냅니다."},
  {"subject":"국어","topic":"반의어","text":"‘넓다’와 뜻이 반대인 말은 무엇인가요?","answer":"좁다","explanation":"‘좁다’는 공간이나 범위가 작다는 뜻입니다."},
  {"subject":"국어","topic":"맞춤법","text":"‘몇 일’과 ‘며칠’ 중 올바른 표기를 고르세요.","answer":"며칠","explanation":"날짜나 날의 수를 물을 때는 ‘며칠’로 씁니다."},
  {"subject":"국어","topic":"접속 표현","text":"‘비가 왔다. ___ 운동장에 물이 고였다.’에 어울리는 말을 쓰세요.","answer":"그래서","explanation":"앞 문장이 원인, 뒤 문장이 결과이므로 ‘그래서’가 어울립니다."},
  {"subject":"국어","topic":"비유","text":"‘구름이 솜사탕처럼 떠 있다’에서 구름을 빗댄 대상은 무엇인가요?","answer":"솜사탕","explanation":"‘처럼’ 앞의 ‘솜사탕’은 구름의 모양을 빗댄 대상입니다."},
  {"subject":"국어","topic":"시간 순서","text":"‘맨 처음’, ‘마지막으로’, ‘그다음’을 시간 순서대로 배열하세요.","answer":"맨 처음 → 그다음 → 마지막으로","explanation":"처음에 일어난 일부터 끝에 일어난 일까지 차례로 놓습니다."},
  {"subject":"국어","topic":"중심 내용","text":"‘도서관에서는 작은 목소리로 이야기한다. 책을 다 읽으면 제자리에 둔다.’의 중심 내용은 무엇인가요?","answer":"도서관에서 지켜야 할 예절","explanation":"작은 목소리 사용과 책 정리는 모두 도서관 예절에 해당합니다."},
  {"subject":"국어","topic":"사실과 의견","text":"‘우리 반 학생은 25명이다.’와 ‘우리 반이 가장 즐겁다.’ 중 의견인 문장은 무엇인가요?","answer":"우리 반이 가장 즐겁다.","explanation":"‘가장 즐겁다’에는 말하는 사람의 판단이 담겨 있습니다."},
  {"subject":"수학","topic":"자연수의 곱셈","text":"24 × 15를 계산하세요.","answer":"360","explanation":"24 × (10 + 5) = 240 + 120 = 360입니다."},
  {"subject":"수학","topic":"나눗셈과 나머지","text":"사탕 29개를 4명에게 똑같이 나누면 한 명당 몇 개를 받고 몇 개가 남나요?","answer":"7개씩 받고 1개가 남습니다.","explanation":"4 × 7 = 28이고 29 − 28 = 1입니다."},
  {"subject":"수학","topic":"소수의 뺄셈","text":"3.7 − 1.85를 계산하세요.","answer":"1.85","explanation":"3.70에서 1.85를 빼면 1.85입니다."},
  {"subject":"수학","topic":"분수의 크기","text":"2/3와 3/5 중 더 큰 분수는 무엇인가요?","answer":"2/3","explanation":"분모를 15로 맞추면 10/15와 9/15가 됩니다."},
  {"subject":"수학","topic":"백분율","text":"20,000원짜리 물건을 15% 할인하면 얼마인가요?","answer":"17,000원","explanation":"할인액은 20,000 × 0.15 = 3,000원입니다."},
  {"subject":"수학","topic":"직사각형의 둘레","text":"가로 8 cm, 세로 5 cm인 직사각형의 둘레를 구하세요.","answer":"26 cm","explanation":"(8 + 5) × 2 = 26 cm입니다."},
  {"subject":"수학","topic":"삼각형의 넓이","text":"밑변 10 cm, 높이 6 cm인 삼각형의 넓이를 구하세요.","answer":"30 cm²","explanation":"밑변 × 높이 ÷ 2 = 10 × 6 ÷ 2 = 30입니다."},
  {"subject":"수학","topic":"평균","text":"세 번의 점수가 70점, 80점, 90점입니다. 평균은 몇 점인가요?","answer":"80점","explanation":"(70 + 80 + 90) ÷ 3 = 80점입니다."},
  {"subject":"수학","topic":"시간 계산","text":"오전 9시 45분에 시작해 50분이 지나면 몇 시 몇 분인가요?","answer":"오전 10시 35분","explanation":"15분 후에 오전 10시가 되고 35분이 더 지납니다."},
  {"subject":"수학","topic":"일차방정식","text":"3x + 4 = 19일 때 x를 구하세요.","answer":"5","explanation":"양변에서 4를 빼면 3x = 15이고, 양변을 3으로 나누면 x = 5입니다."},
  {"subject":"과학","topic":"태양계","text":"태양계에서 스스로 빛을 내는 중심 천체는 무엇인가요?","answer":"태양","explanation":"태양은 별이며, 행성은 태양빛을 반사합니다."},
  {"subject":"과학","topic":"지구의 자전","text":"낮과 밤이 번갈아 나타나는 주된 이유는 무엇인가요?","answer":"지구의 자전","explanation":"지구가 자전하면서 한 지역이 태양을 향할 때는 낮, 반대쪽으로 돌아갈 때는 밤이 됩니다."},
  {"subject":"과학","topic":"자석","text":"자석의 N극과 S극을 가까이하면 어떤 힘이 작용하나요?","answer":"서로 끌어당기는 힘","explanation":"서로 다른 극은 끌어당기고 같은 극은 밀어냅니다."},
  {"subject":"과학","topic":"식물의 뿌리","text":"식물에서 물과 무기 양분을 주로 흡수하는 부분은 어디인가요?","answer":"뿌리","explanation":"뿌리는 흙 속에서 물과 무기 양분을 흡수합니다."},
  {"subject":"과학","topic":"광합성","text":"식물이 광합성에 사용하는 에너지는 어디에서 오나요?","answer":"빛","explanation":"식물은 빛 에너지를 이용해 양분을 만듭니다."},
  {"subject":"과학","topic":"응결","text":"차가운 컵 겉에 물방울이 맺히는 현상은 무엇인가요?","answer":"응결","explanation":"공기 중 수증기가 차가워지면서 액체 물로 바뀝니다."},
  {"subject":"과학","topic":"혼합물의 분리","text":"물과 큰 모래 알갱이가 섞여 있을 때 모래를 분리하는 방법을 하나 쓰세요.","answer":"거름종이로 거르기","explanation":"물은 거름종이를 통과하고 큰 모래 알갱이는 남습니다."},
  {"subject":"과학","topic":"전기 회로","text":"전구와 전지를 잇는 회로 중간이 끊어지면 전구는 어떻게 되나요?","answer":"꺼집니다.","explanation":"회로가 끊어지면 전류가 흐를 수 없습니다."},
  {"subject":"과학","topic":"소리","text":"기타 줄을 뜯었을 때 소리를 만드는 줄의 움직임을 무엇이라고 하나요?","answer":"진동","explanation":"기타 줄이 빠르게 떨며 주변 공기를 진동시킵니다."},
  {"subject":"과학","topic":"먹이 관계","text":"풀이 있는 곳에서 메뚜기가 풀을 먹고 개구리가 메뚜기를 먹습니다. 생산자는 무엇인가요?","answer":"풀","explanation":"풀은 광합성으로 스스로 양분을 만듭니다."},
  {"subject":"영어","topic":"be동사","text":"빈칸을 채우세요. I ___ a student.","answer":"am","explanation":"주어가 I일 때 현재형 be동사는 am입니다."},
  {"subject":"영어","topic":"복수형","text":"child의 복수형을 쓰세요.","answer":"children","explanation":"child는 복수형이 규칙적으로 -s를 붙이는 단어가 아닙니다."},
  {"subject":"영어","topic":"과거형","text":"빈칸을 채우세요. We ___ soccer yesterday. (play)","answer":"played","explanation":"yesterday가 과거를 나타내므로 play의 과거형 played를 씁니다."},
  {"subject":"영어","topic":"부정문","text":"‘He likes milk.’를 부정문으로 바꾸세요.","answer":"He does not like milk.","explanation":"does not 뒤에는 동사원형 like를 씁니다."},
  {"subject":"영어","topic":"장소 전치사","text":"‘책상 아래에’라는 뜻이 되도록 빈칸을 채우세요. ___ the desk","answer":"under","explanation":"under는 어떤 물체의 아래쪽에 있음을 나타냅니다."},
  {"subject":"영어","topic":"비교급","text":"‘더 빠른’에 해당하는 fast의 비교급을 쓰세요.","answer":"faster","explanation":"짧은 형용사 fast에 -er를 붙여 비교급을 만듭니다."},
  {"subject":"영어","topic":"관사","text":"빈칸을 채우세요. I have ___ orange.","answer":"an","explanation":"orange는 모음 소리로 시작하므로 an을 씁니다."},
  {"subject":"영어","topic":"의문사","text":"장소를 묻는 문장의 빈칸을 채우세요. ___ is the library?","answer":"Where","explanation":"Where는 ‘어디’라는 뜻으로 장소를 물을 때 씁니다."},
  {"subject":"영어","topic":"대명사","text":"빈칸을 채우세요. Mina and I are friends. ___ are in the same class.","answer":"We","explanation":"말하는 사람 I를 포함한 여러 명을 가리킬 때 we를 씁니다."},
  {"subject":"영어","topic":"짧은 글 읽기","text":"‘Tom has a red bag and two blue pencils.’에서 연필은 몇 자루인가요?","answer":"두 자루","explanation":"‘two blue pencils’는 파란 연필 두 자루라는 뜻입니다."},
  {"subject":"사회","topic":"지도 기호","text":"지도에서 학교나 병원처럼 어떤 장소를 간단한 그림으로 표시한 것을 무엇이라고 하나요?","answer":"지도 기호","explanation":"지도 기호를 쓰면 시설의 위치를 작은 지도에도 표시할 수 있습니다."},
  {"subject":"사회","topic":"방위","text":"북쪽을 바라보고 서 있을 때 오른쪽은 어느 방향인가요?","answer":"동쪽","explanation":"북쪽을 향해 서면 오른쪽은 동쪽이고 왼쪽은 서쪽입니다."},
  {"subject":"사회","topic":"공공시설","text":"책을 빌리거나 자료를 찾아볼 수 있는 공공시설의 예를 하나 쓰세요.","answer":"도서관","explanation":"공공도서관은 주민이 책과 자료를 이용하는 곳입니다."},
  {"subject":"사회","topic":"지역사회","text":"주민들이 동네의 쓰레기 문제를 해결하기 위해 함께할 수 있는 행동을 하나 쓰세요.","answer":"동네 청소에 함께 참여합니다.","explanation":"주민이 공동으로 참여하면 주변 환경을 개선할 수 있습니다."},
  {"subject":"사회","topic":"규칙과 약속","text":"횡단보도에서 신호를 지키는 이유는 무엇인가요?","answer":"보행자와 운전자의 안전을 지키기 위해서입니다.","explanation":"정해진 신호에 따라 움직이면 서로의 이동을 예상하기 쉽습니다."},
  {"subject":"사회","topic":"민주적 의사결정","text":"학급에서 여러 후보 중 대표를 고를 때 각자 한 표를 행사하는 방법을 무엇이라고 하나요?","answer":"투표","explanation":"투표를 통해 구성원 각자가 자신의 선택을 표시할 수 있습니다."},
  {"subject":"사회","topic":"생산과 소비","text":"빵집이 빵을 만드는 일과 손님이 빵을 사 먹는 일 중 생산에 해당하는 것은 무엇인가요?","answer":"빵집이 빵을 만드는 일","explanation":"물건이나 서비스를 만드는 것은 생산이고, 사용하거나 사 먹는 것은 소비입니다."},
  {"subject":"사회","topic":"교통수단","text":"출근 시간에 버스나 지하철을 함께 이용하면 줄일 수 있는 문제를 하나 쓰세요.","answer":"교통 혼잡","explanation":"여러 사람이 한 교통수단을 이용하면 도로에 다니는 승용차 수를 줄이는 데 도움이 됩니다."},
  {"subject":"사회","topic":"역사 자료","text":"옛날 사람이 직접 쓴 편지로 알 수 있는 내용을 하나 쓰세요.","answer":"당시 사람의 생활이나 생각","explanation":"편지에 남은 표현과 사건을 살펴 당시의 생활이나 생각을 추정할 수 있습니다."},
  {"subject":"사회","topic":"문화유산","text":"한글 창제의 뜻과 글자 원리를 담은 책 이름은 무엇인가요?","answer":"훈민정음","explanation":"훈민정음은 새 문자와 관련된 원리 및 쓰는 방법을 담은 기록입니다."}
];

const sampleOwnerId='sample-library';

function addSampleQuestions(target){
  target.users[sampleOwnerId]={nickname:'샘플 문제'};
  for(const [index,sample] of sampleProblems.entries()){
    // Keep IDs stable because saved sessions and wrong notes refer to them.
    const key='sample-'+(index+1);
    const options=(sample.options||[]).map((text,i)=>({id:key+'-'+(i+1),text}));
    const correctOption=options.find(option=>option.text===sample.answer);
    target.questions[key]={
      id:key,ownerId:sampleOwnerId,visibility:'public',deleted:false,
      grade:'공통',subject:sample.subject,unit:'기초 연습',topic:sample.topic,difficulty:'하',
      type:options.length?'mcq':'short',text:sample.text,options,
      bookName:'샘플 문제',imagePath:null,createdAt:'2000-01-01T00:00:00.000Z',
      updatedAt:'2000-01-01T00:00:00.000Z'
    };
    target.questionAnswers[key]={
      ownerId:sampleOwnerId,correctOptionId:correctOption?.id??null,
      correctText:options.length?null:sample.answer,
      explanation:sample.explanation,explanationImage:null
    };
  }
}

function sampleProblemsHtml(){
  return ['국어','수학','과학','영어','사회'].map(subject=>{
    const questions=sampleProblems.filter(q=>q.subject===subject);
    return `<details class="card"><summary>${subject} ${questions.length}문제</summary>
      ${questions.map((q,i)=>`<article class="card">
        <p class="muted">${esc(q.topic)}</p>
        <h3>${i+1}. ${esc(q.text)}</h3>
        ${q.options?`<ol>${q.options.map(option=>`<li>${esc(option)}</li>`).join('')}</ol>`:''}
        <details><summary>정답과 해설 보기</summary><p><strong>정답</strong> ${esc(q.answer)}</p><p>${esc(q.explanation)}</p></details>
      </article>`).join('')}
    </details>`;
  }).join('');
}

async function openTestCatalog(){
  if(guestMode){
    show(`<h1>테스트모드</h1><p>로그인 없이 학습 기능을 체험할 수 있습니다. 등록한 문제와 학습 기록은 이 브라우저에서만 사용합니다.</p>${learningMenuHtml()}<h2>샘플 문제</h2>${sampleProblemsHtml()}`);
    bindLearningMenu();
    return;
  }
  const account=uid, version=accountVersion;
  show('<h1>테스트모드</h1><p>문제 목록을 불러오는 중입니다.</p>');
  const catalogPage=page;
  try{
    const {data:admin,error}=await supabase.rpc('is_learning_admin');
    if(error&&error.code!=='PGRST202')throw error;
    // Supabase RLS limits this query to the signed-in account's read permissions.
    const rows=await loadRecords(query=>query.eq('kind','questions').eq('data->>deleted','false'));
    if(account!==uid||version!==accountVersion||page!==catalogPage)return;
    const questions=rows.map(row=>row.data);
    show(`
      <h1>테스트모드</h1>
      <p>${admin?'학습 기능을 이용하거나 전체 등록 문제를 둘러볼 수 있습니다.':'학습 기능을 이용하거나 내 문제와 공개 문제를 둘러볼 수 있습니다.'}</p>
      ${learningMenuHtml()}
      <h2>샘플 문제</h2>
      ${sampleProblemsHtml()}
      <h2>${admin?'전체 등록 문제':'내 문제와 공개 문제'}</h2>
      ${questions.length?questions.map(q=>`<article class="card">
        <p class="muted">${esc([q.grade,q.subject,q.unit,q.topic].filter(Boolean).join(' · '))} · ${q.visibility==='public'?'공개':'비공개'}</p>
        ${problemBody(q,true)}
        ${renderOptions(q.options)}
      </article>`).join(''):'<p>표시할 등록 문제가 없습니다.</p>'}
    `);
    bindLearningMenu();
  }catch(error){
    if(account!==uid||version!==accountVersion||page!==catalogPage)return;
    show(`<h1>테스트모드</h1><p>문제 목록을 불러오지 못했습니다.</p>${btn('retryTestCatalog','다시 시도')}`);
    msg(authError(error),true);
    click('retryTestCatalog',openTestCatalog);
  }
}

function enterTestMode(){
  if(guestMode)return leaveGuestTestMode();
  if(!uid&&!activeUserId)return openGuestTestMode();
  setTestMode(!testModeRequested);
  if(adminMode&&uid)return openAccount(uid);
  if(!testModeRequested)return uid?dashboard():auth();
  if(uid)return openTestCatalog();
  msg('계정 설정을 완료하면 테스트모드가 열립니다.');
}

const testModeButton=document.createElement('button');
testModeButton.type='button';
testModeButton.id='testMode';
testModeButton.textContent='테스트모드';
$('adminMode').before(testModeButton);
testModeButton.onclick=guard(enterTestMode);

const backgroundThemes=[
  ['sky','하늘색'],['mint','민트색'],['lavender','연보라색'],['peach','복숭아색'],['cream','크림색']
];
const themeStorageKey='eun-pro-background-theme';
let selectedTheme='sky';
try{
  const savedTheme=localStorage.getItem(themeStorageKey);
  if(backgroundThemes.some(([value])=>value===savedTheme))selectedTheme=savedTheme;
}catch{/* The palette still works if browser storage is unavailable. */}

const themePalette=document.createElement('fieldset');
themePalette.className='background-palette';
themePalette.setAttribute('aria-label','배경색');
for(const [value,name] of backgroundThemes){
  const swatch=document.createElement('label');
  swatch.dataset.theme=value;
  swatch.title=name;
  const radio=document.createElement('input');
  radio.type='radio';
  radio.name='background-theme';
  radio.value=value;
  radio.checked=value===selectedTheme;
  radio.setAttribute('aria-label',name);
  const chip=document.createElement('span');
  chip.setAttribute('aria-hidden','true');
  swatch.append(radio,chip);
  themePalette.append(swatch);
}
$('nav').append(themePalette);
document.body.dataset.theme=selectedTheme;
themePalette.onchange=event=>{
  const value=event.target.value;
  if(!backgroundThemes.some(([theme])=>theme===value))return;
  document.body.dataset.theme=value;
  try{localStorage.setItem(themeStorageKey,value);}
  catch{/* Keep the current color for this page. */}
};

function setTestMode(active){
  testModeRequested=active;
  testModeButton.textContent=active?'테스트모드 나가기':'테스트모드';
}

function goHome(){
  if(testModeRequested&&uid)return openTestCatalog();
  if(adminMode)adminDashboard();
  else dashboard();
}
click('home',goHome);
click('brandHome',event=>{
  if(event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey||(!supabase&&!guestMode))return;
  event.preventDefault();
  goHome();
});
click('adminMode',enterAdminMode);
click('logout',logout);
initializeSupabase().catch(error=>{
  if(guestMode)return;
  show('<h1>Supabase에 연결하지 못했습니다.</h1>');
  msg(authError(error),true);
});

// OCR runs in the browser. Only the library and language data are downloaded.
const OCR_CDN='https://cdn.jsdelivr.net/npm/tesseract.js@6.0.1/dist';
let ocrLibrary;

function loadOcrLibrary(){
  ocrLibrary??=new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src=OCR_CDN+'/tesseract.min.js';
    script.onload=()=>{
      if(window.Tesseract?.createWorker)resolve(window.Tesseract);
      else reject(Error('글자 인식 도구를 불러오지 못했습니다.'));
    };
    script.onerror=()=>{
      script.remove();
      reject(Error('글자 인식 도구를 다운로드할 수 없습니다. 인터넷 연결을 확인해 주세요.'));
    };
    document.head.append(script);
  }).catch(error=>{ocrLibrary=null;throw error;});
  return ocrLibrary;
}

function prepareOcrCanvas(image){
  const longest=Math.max(image.naturalWidth,image.naturalHeight);
  const scale=Math.min(2,Math.max(1,1700/longest),2600/longest);
  const width=Math.max(1,Math.round(image.naturalWidth*scale));
  const height=Math.max(1,Math.round(image.naturalHeight*scale));
  const border=24;
  const canvas=document.createElement('canvas');
  canvas.width=width+2*border;
  canvas.height=height+2*border;
  const context=canvas.getContext('2d',{willReadFrequently:true});
  context.fillStyle='#fff';
  context.fillRect(0,0,canvas.width,canvas.height);
  context.imageSmoothingQuality='high';
  context.drawImage(image,border,border,width,height);
  return canvas;
}

function boostOcrContrast(canvas){
  const context=canvas.getContext('2d');
  const {width,height}=canvas;
  const pixels=context.getImageData(0,0,width,height);
  for(let i=0;i<pixels.data.length;i+=4){
    const gray=0.299*pixels.data[i]+0.587*pixels.data[i+1]+0.114*pixels.data[i+2];
    const value=(gray-128)*1.35+128;
    pixels.data[i]=pixels.data[i+1]=pixels.data[i+2]=value;
  }
  context.putImageData(pixels,0,0);
}

async function readPhotoText(photo,includeMarkers=false,layoutMode='6'){
  const {createWorker}=await loadOcrLibrary();
  let worker;
  try{
    const image=new Image();
    image.src=photo;
    await image.decode();
    const prepared=prepareOcrCanvas(image);
    boostOcrContrast(prepared);
    worker=await createWorker(['kor','eng'],1,{workerPath:OCR_CDN+'/worker.min.js'});
    // A single question is usually one block. Retry with automatic layout
    // and the original colors when the first pass is uncertain.
    await worker.setParameters({tessedit_pageseg_mode:layoutMode});
    const first=(await worker.recognize(prepared,{},includeMarkers?{blocks:true}:undefined)).data;
    let best=first;
    if(layoutMode==='6'&&(first.confidence<75||!first.text.trim())){
      await worker.setParameters({tessedit_pageseg_mode:'3'});
      const alternate=(await worker.recognize(prepareOcrCanvas(image),{},includeMarkers?{blocks:true}:undefined)).data;
      const firstLength=first.text.replace(/\s/g,'').length;
      const alternateLength=alternate.text.replace(/\s/g,'').length;
      if(alternateLength&&(!firstLength||
        (alternate.confidence>first.confidence&&alternateLength>=firstLength*0.75))){
        best=alternate;
      }
    }
    const markers=[], positionedWords=[];
    if(includeMarkers){
      const words=(best.blocks||[]).flatMap(block=>
        (block.paragraphs||[]).flatMap(paragraph=>
          (paragraph.lines||[]).flatMap(line=>line.words||[])));
      const scaleX=image.naturalWidth/(prepared.width-48);
      const scaleY=image.naturalHeight/(prepared.height-48);
      for(const word of words){
        const symbol=word.text.trim().match(/^[①②③④⑤]/)?.[0];
        if(!word.bbox)continue;
        const x=(word.bbox.x0-24)*scaleX,y=(word.bbox.y0-24)*scaleY;
        const width=(word.bbox.x1-word.bbox.x0)*scaleX,height=(word.bbox.y1-word.bbox.y0)*scaleY;
        positionedWords.push({text:normalizeMathGlyphs(word.text).trim(),x,y,width,height});
        if(symbol)markers.push({number:'①②③④⑤'.indexOf(symbol)+1,x,y,height});
      }
    }
    return {text:normalizeMathGlyphs(best.text).trim(),confidence:best.confidence,markers,words:positionedWords};
  }catch{
    throw Error('사진에서 글자를 읽지 못했습니다. 인터넷 연결과 사진 상태를 확인해 주세요.');
  }finally{
    await worker?.terminate();
  }
}
