'use strict';
function bindAuth() {
  const pv = $('#auth-privacy');
  if (pv) pv.innerHTML = '<summary>Privacidad y uso de tus datos</summary>' + privacyInner();
  $('#auth-form').addEventListener('submit', onAuthSubmit);
  for (const b of $$('#auth-tabs button')) b.addEventListener('click', () => setAuthMode(b.dataset.mode));
  $('#auth-forgot').addEventListener('click', () => setAuthMode(authMode === 'reset' ? 'in' : 'reset'));
}
async function logout() {
  saver.flushAll();
  for (let i = 0; i < 25 && (saver.pend.size || saver.busy.size); i++) await wait(150);
  try { await sb.auth.signOut(); } catch (e) {}
  location.reload();
}
function exportData() {
  const payload = { app: 'Ascend', version: 1, exportedAt: new Date().toISOString(), docs: store.docs };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'ascend-datos-' + todayKey() + '.json';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1500);
}
const IMPORT_COLS = ['config', 'days', 'measures', 'labs', 'questions', 'foods', 'recipes', 'reminders'];
async function importData(input) {
  const file = input.files && input.files[0];
  input.value = '';
  if (!file || S.readonly) return;
  let parsed = null;
  try { parsed = JSON.parse(await file.text()); } catch (e) { parsed = null; }
  const docs = parsed && parsed.docs && typeof parsed.docs === 'object' ? parsed.docs : null;
  if (!docs) { S.dataMsg = 'Ese archivo no es un respaldo de Ascend.'; renderAjustes(); return; }
  const rows = [];
  const now = new Date().toISOString();
  for (const path of Object.keys(docs)) {
    const seg = path.split('/');
    const data = docs[path];
    if (seg.length !== 2 || IMPORT_COLS.indexOf(seg[0]) < 0 || !/^[A-Za-z0-9_\-.~:@+]{1,200}$/.test(seg[1])) continue;
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    let payload = data;
    // Para contadores y retos: unir por id en vez de reemplazar, así no se borra lo que ya tienes.
    if ((path === 'config/counters' || path === 'config/bosses') && Array.isArray(data.items)) {
      // Leer lo que hay AHORA en el servidor (no solo en memoria) para no sobreescribir nada.
      let cur = store.docs[path];
      try {
        const got = await sb.from('docs').select('data').eq('user_id', store.userId).eq('path', path);
        const row = got && !got.error && Array.isArray(got.data) ? got.data[0] : null;
        if (row && row.data && typeof row.data === 'object') cur = row.data;
      } catch (e) {}
      const curItems = cur && Array.isArray(cur.items) ? cur.items : [];
      const seen = {};
      const merged = [];
      for (const it of curItems) { if (it && it.id) { seen[it.id] = 1; merged.push(it); } }
      for (const it of data.items) { if (it && it.id && !seen[it.id]) { seen[it.id] = 1; merged.push(it); } }
      payload = Object.assign({}, cur || {}, data, { items: merged });
    }
    rows.push({ user_id: store.userId, path, data: payload, updated_at: now });
  }
  if (!rows.length) { S.dataMsg = 'El archivo no trae registros para importar.'; renderAjustes(); return; }
  S.dataMsg = 'Importando ' + rows.length + ' registros…';
  renderAjustes();
  try {
    for (let i = 0; i < rows.length; i += 200) {
      const res = await sb.from('docs').upsert(rows.slice(i, i + 200), { onConflict: 'user_id,path' });
      if (res.error) throw normErr(res.error, res.status);
    }
    await store.load();
    store.emit();
    S.dataMsg = 'Listo: se importaron ' + rows.length + ' registros.';
  } catch (e) {
    S.dataMsg = 'No se pudo importar. Revisa tu conexión e intenta de nuevo.';
  }
  renderAjustes();
}
async function wipeData() {
  saver.pend.clear();
  const res = await sb.from('docs').delete().eq('user_id', store.userId);
  if (res.error) { S.dataMsg = 'No se pudieron borrar los datos. Intenta de nuevo.'; renderAjustes(); return; }
  location.reload();
}

/* ---------- plan personal: perfil, objetivos y metas ---------- */
S.chat = { items: [], busy: false, err: '', remaining: null };
S.habits = null;
S.guide = null;

const prof = () => S.profile || {};
const profileGoal = () => (GOALS.some(g => g.k === prof().goal) ? prof().goal : '');
const hasCond = k => Array.isArray(prof().cond) && prof().cond.indexOf(k) >= 0;
const hasDiet = k => Array.isArray(prof().diet) && prof().diet.indexOf(k) >= 0;
const goalLabel = k => (GOALS.find(g => g.k === k) || {}).label || '';
const labelsOf = (list, keys) => list.filter(x => (keys || []).indexOf(x.k) >= 0).map(x => x.label);
function userAge() { return ageOn(prof().birth, todayKey()); }
/* cómo se lee cada meta según la persona: con enfermedad renal la proteína es un tope; para adultos que quieren bajar de peso, las calorías también */
function goalKind(k) {
  if (k === 'p') return hasCond('renal') ? 'max' : 'min';
  if (k === 'kcal') { const a = userAge(); return profileGoal() === 'bajar' && a != null && a >= 18 ? 'max' : 'meta'; }
  return GOAL_KIND[k];
}
function habitsList() {
  if (S.habits && Array.isArray(S.habits.items)) return S.habits.items.filter(x => x && x.k && x.label);
  return HABITS_BY_GOAL[profileGoal() || 'mantener'];
}
function guideShop() { return S.guide && Array.isArray(S.guide.shop) ? S.guide.shop.filter(x => x && x.k && x.label) : []; }
function guideList(sec) { return S.guide && Array.isArray(S.guide[sec]) ? S.guide[sec].filter(x => x && x.id && x.t) : []; }

/* Energía: adolescentes (13 a 17) con la ecuación EER del IOM (2005), que ya incluye el crecimiento;
   adultos con Mifflin-St Jeor por factor de actividad. Los topes siguen OMS e IOM. */
function computePlan(i) {
  const age = ageOn(i.birth, todayKey());
  if (i.sex !== 'm' && i.sex !== 'f') return { err: 'Elige tu sexo: lo usan las fórmulas de calorías.' };
  if (age == null) return { err: 'Escribe tu fecha de nacimiento.' };
  if (age < 13) return { err: 'Ascend está pensada para personas de 13 años o más. Pide a tu pediatra que te ayude con tus metas.' };
  const w = parseNum(i.weight), h = parseNum(i.height);
  if (!(h >= 100 && h <= 230)) return { err: 'Escribe tu estatura en centímetros, entre 100 y 230.' };
  if (!(w >= 25 && w <= 300)) return { err: 'Escribe tu peso en kilos, entre 25 y 300.' };
  if (!GOALS.some(g => g.k === i.goal)) return { err: 'Elige tu objetivo.' };
  const ai = ACTIVITY.findIndex(a => a.k === i.activity);
  if (ai < 0) return { err: 'Elige tu nivel de actividad.' };
  const cond = k => (i.cond || []).indexOf(k) >= 0;
  const teen = age < 18, hm = h / 100, bmi = w / (hm * hm), goal = i.goal, fast = i.pace === 'moderado';
  let maint;
  if (teen) {
    const pa = i.sex === 'm' ? [1, 1.13, 1.26, 1.42][ai] : [1, 1.16, 1.31, 1.56][ai];
    maint = i.sex === 'm' ? 88.5 - 61.9 * age + pa * (26.7 * w + 903 * hm) + 25 : 135.3 - 30.8 * age + pa * (10 * w + 934 * hm) + 25;
  } else {
    maint = (10 * w + 6.25 * h - 5 * age + (i.sex === 'm' ? 5 : -161)) * [1.2, 1.375, 1.55, 1.725][ai];
  }
  const notes = [];
  const r = { age, teen, bmi: r1(bmi), maint: r10(maint), notes, hideCal: cond('tca') };
  // % de grasa corporal (método US Navy, en cm). Opcional: necesita cintura y cuello (y cadera en mujeres).
  r.bodyfat = null;
  const waist = parseNum(i.waist), neck = parseNum(i.neck), hip = parseNum(i.hip);
  if (waist > 0 && neck > 0 && waist > neck && (i.sex === 'm' || hip > 0)) {
    let bf;
    if (i.sex === 'm') bf = 495 / (1.0324 - 0.19077 * Math.log10(waist - neck) + 0.15456 * Math.log10(h)) - 450;
    else bf = 495 / (1.29579 - 0.35004 * Math.log10(waist - hip + neck) + 0.22100 * Math.log10(h)) - 450;
    if (isFinite(bf) && bf >= 3 && bf <= 60) r.bodyfat = r1(bf);
  }
  r.water = cond('renal') ? null : Math.min(3500, Math.max(1500, Math.round(w * 35 / 250) * 250)) + (cond('embarazo') ? 500 : 0);
  r.sleep = teen ? 9 : 8;
  r.steps = Math.min(12000, [6000, 7500, 9000, 10000][ai] + (goal === 'bajar' && !teen ? 1000 : 0));
  if (r.hideCal) {
    r.clear = NK.filter(k => k !== 'na');
    notes.push('Con un trastorno de la conducta alimentaria, contar calorías puede hacer daño. Ascend no te pone metas de calorías, nutrientes ni peso: arma esas metas con tu equipo de salud.');
    notes.push('Si te sientes mal, en Colombia puedes llamar a la Línea 106 (Bogotá) o a la 192, opción 4. En una emergencia, al 123.');
    for (const k of NK) r[k] = null;
    return r;
  }
  const preg = cond('embarazo');
  let adj = 0;
  if (goal === 'bajar') {
    if (teen) notes.push('Estás creciendo: Ascend no te pone déficit de calorías. Tu plan cuida el peso con hábitos; si necesitas bajar, hazlo con tu pediatra o nutricionista.');
    else if (cond('embarazo')) notes.push('En embarazo o lactancia no se hace déficit de calorías: tu plan queda en mantenimiento.');
    else if (bmi < 18.5) notes.push('Tu IMC está por debajo de 18,5, así que bajar de peso no es sano para ti. Tu plan queda en mantenimiento; habla con tu médico.');
    else adj = fast ? -500 : -250;
  } else if (goal === 'subir') adj = fast ? 450 : 250;
  else if (goal === 'musculo') adj = fast ? 300 : 150;
  if (preg) adj = 0;
  let kcal = r10(maint + adj);
  const floor = i.sex === 'm' ? 1500 : 1200;
  if (adj < 0 && kcal < floor) {
    if (maint <= floor) { kcal = r10(maint); adj = 0; notes.push('Tu gasto estimado ya es bajo, así que bajar de peso sin supervisión no es seguro para ti. Tu plan queda en mantenimiento; habla con tu médico.'); }
    else { kcal = floor; adj = kcal - maint; notes.push('Tus calorías quedan en ' + fmtInt(floor) + ', el mínimo seguro sin supervisión médica.'); }
  }
  r.kcal = kcal;
  const gkg = teen ? (goal === 'musculo' ? 1.2 : 1.0) : ({ bajar: 1.4, mantener: 1.0, subir: 1.2, musculo: 1.6 })[goal];
  const pCalc = Math.round(w * (preg ? 1.1 : gkg));
  r.p = cond('renal') ? null : pCalc;
  r.f = Math.round(kcal * (goal === 'subir' ? 0.33 : goal === 'musculo' ? 0.28 : 0.3) / 9);
  r.sf = Math.round(kcal * 0.1 / 9);
  r.c = cond('diabetes') ? null : Math.max(0, Math.round((kcal - pCalc * 4 - r.f * 9) / 4));
  r.s = Math.round(kcal * (goal === 'bajar' || cond('diabetes') ? 0.12 : 0.15) / 4);
  r.fi = Math.min(38, Math.max(20, Math.round(kcal * 14 / 1000)));
  r.na = cond('renal') ? null : cond('hta') ? 1500 : 2000;
  if (preg) {
    r.clear = ['kcal', 'c', 'f', 'sf', 's'];
    for (const k of r.clear) r[k] = null;
    r.fi = 28;
    r.hideKcal = true;
  }
  const kg = Math.abs(adj) * 7 / 7700;
  if (adj < 0) notes.push('Con este plan bajarías cerca de ' + fmtNum(kg, 1, 1) + ' kg por semana.');
  else if (adj > 0) notes.push((teen ? 'Además de lo que necesitas para crecer, ' : '') + 'el plan suma ' + fmtInt(adj) + ' kcal al día: cerca de ' + fmtNum(kg, 1, 1) + ' kg por semana.');
  if (teen) notes.push('Para menores de 18 Ascend usa la ecuación de energía del IOM, que incluye lo que tu cuerpo gasta en crecer.');
  if (cond('renal')) notes.push('Con enfermedad renal, la proteína, el sodio y los líquidos los define tu nefrólogo: Ascend deja esas metas como las tengas.');
  if (cond('diabetes')) notes.push('Con diabetes, los carbohidratos los define tu médico: Ascend no los fija.');
  if (cond('hta')) notes.push('Con presión alta, el sodio queda en 1.500 mg salvo que tu médico te indique otra cifra.');
  if (preg) notes.push('En embarazo o lactancia las calorías cambian según el trimestre o la lactancia: esa cifra te la da tu médico. Ascend fija proteína (1,1 g por kilo), fibra, agua, sueño y pasos.');
  notes.push('Pésate cada 2 a 4 semanas; si el peso no se mueve como esperas, recalcula.');
  return r;
}

/* ---------- hoja: asistente guiado ---------- */
function openPlan() {
  if (S.readonly) return;
  const p = prof(), tk = todayKey();
  const w = latestOn('weight', tk), h = latestOn('height', tk);
  openSheet({ kind: 'plan', step: 'form', wiz: 0, err: '', res: null, in: {
    sex: p.sex === 'm' || p.sex === 'f' ? p.sex : '', birth: p.birth || '',
    height: h ? numText(h) : '', weight: w ? numText(w) : '',
    waist: (v => v ? numText(v) : '')(latestOn('waist', tk)),
    neck: (v => v ? numText(v) : '')(latestOn('neck', tk)),
    hip: (v => v ? numText(v) : '')(latestOn('hip', tk)),
    goal: profileGoal(), pace: p.pace === 'moderado' ? 'moderado' : 'suave',
    physique: PHYSIQUES.some(x => x.k === p.physique) ? p.physique : 'general',
    goalWeight: Number(p.goalWeight) > 0 ? numText(p.goalWeight) : '',
    mealsDay: ['3', '4', '5', '6'].indexOf(String(p.mealsDay)) >= 0 ? String(p.mealsDay) : '',
    experience: EXPERIENCE.some(x => x.k === p.experience) ? p.experience : '',
    trainDays: TRAINDAYS.some(x => x.k === p.trainDays) ? p.trainDays : '',
    activity: ACTIVITY.some(a => a.k === p.activity) ? p.activity : '',
    diet: Array.isArray(p.diet) ? p.diet.slice() : [], cond: Array.isArray(p.cond) ? p.cond.slice() : []
  } });
}
function readPlanInputs(st) {
  if (!st || !st.in) return;
  document.querySelectorAll('[data-pl]').forEach(el => { st.in[el.dataset.pl] = el.value; });
}
const plTgl = (f, x, on, multi) => '<button type="button" class="tgl" id="pl-' + f + '-' + x.k + '" data-act="' + (multi ? 'pl-tog' : 'pl-set') + '" data-f="' + f + '" data-v="' + x.k + '" aria-pressed="' + !!on + '">' + esc(x.label) + (x.sub ? '<small>' + esc(x.sub) + '</small>' : '') + '</button>';
/* Botón grande con ícono (dibujo) para una opción de selección única. */
const plBig = (f, x, on, icon) => '<button type="button" class="tgl big" data-act="pl-pick" data-f="' + f + '" data-v="' + x.k + '" aria-pressed="' + !!on + '"><span class="tgl-ico" aria-hidden="true">' + icon + '</span><span class="tgl-tx"><b>' + esc(x.label) + '</b>' + (x.sub ? '<small>' + esc(x.sub) + '</small>' : '') + '</span></button>';

const PLAN_ICON = {
  sex: { m: '👨', f: '👩' },
  goal: { mantener: '⚖️', bajar: '📉', subir: '📈', musculo: '💪' },
  physique: { definido: '🏃', vtaper: '🔺', volumen: '🏋️', general: '🧍' },
  experience: { nuevo: '🌱', medio: '📗', avanzado: '🔥' },
  trainDays: { d0: '🛋️', d3: '📅', d5: '🗓️', d6: '⚡' },
  activity: { sed: '🪑', lig: '🚶', mod: '🏃', int: '🚴', atl: '🏆' }
};
const icoFor = (f, k) => (PLAN_ICON[f] && PLAN_ICON[f][k]) || '•';

/* Pasos del asistente. Cada uno es una pregunta. */
function planSteps() {
  return ['sex', 'age', 'body', 'goal', 'goalw', 'physique', 'experience', 'trainDays', 'meals', 'activity', 'measures', 'diet', 'cond'];
}

function planStepHTML(st, step) {
  const i = st.in, tk = todayKey();
  const bigGrid = html => '<div class="tgl-grid">' + html + '</div>';
  switch (step) {
    case 'sex':
      return '<h3 class="wiz-q">¿Cuál es tu sexo?</h3><p class="wiz-help">Sirve para calcular tu gasto de energía.</p>' +
        bigGrid([{ k: 'm', label: 'Hombre' }, { k: 'f', label: 'Mujer' }].map(x => plBig('sex', x, i.sex === x.k, icoFor('sex', x.k))).join(''));
    case 'age':
      return '<h3 class="wiz-q">¿Cuándo naciste?</h3><p class="wiz-help">Tu edad cambia cuánta energía necesitas.</p>' +
        '<div class="field big-field"><input type="date" id="pl-birth" data-pl="birth" min="1900-01-01" max="' + tk + '" value="' + esc(i.birth) + '"></div>';
    case 'body':
      return '<h3 class="wiz-q">Estatura y peso</h3><p class="wiz-help">La base de todos tus cálculos.</p>' +
        '<div class="grid2">' +
          '<div class="field"><label class="lbl" for="pl-height">Estatura (cm)</label><input type="text" inputmode="decimal" id="pl-height" data-pl="height" autocomplete="off" value="' + esc(i.height) + '"></div>' +
          '<div class="field"><label class="lbl" for="pl-weight">Peso (kg)</label><input type="text" inputmode="decimal" id="pl-weight" data-pl="weight" autocomplete="off" value="' + esc(i.weight) + '"></div>' +
        '</div>';
    case 'goal': {
      const pace = i.goal && i.goal !== 'mantener';
      return '<h3 class="wiz-q">¿Qué quieres lograr?</h3><p class="wiz-help">Tu objetivo principal ahora.</p>' +
        bigGrid(GOALS.map(x => plBig('goal', x, i.goal === x.k, icoFor('goal', x.k))).join('')) +
        (pace ? '<div class="field"><span class="lbl">¿Qué tan rápido?</span><div class="toggles">' + PACES.map(x => plTgl('pace', x, i.pace === x.k)).join('') + '</div>' +
          '<p class="hint">' + (i.goal === 'bajar'
            ? 'Suave: bajas despacio y cuidas el músculo. Rápido: bajas más rápido pero cuesta más sostenerlo.'
            : 'Suave: subes músculo limpio, con poca grasa. Rápido: subes más rápido pero acumulas más grasa.') + '</p></div>' : '');
    }
    case 'goalw':
      return '<h3 class="wiz-q">¿Cuál es tu peso objetivo?</h3><p class="wiz-help">Opcional. Con él dibujamos tu curva de progreso y una fecha estimada. Puedes saltarlo.</p>' +
        '<div class="field big-field"><input type="text" inputmode="decimal" id="pl-goalWeight" data-pl="goalWeight" autocomplete="off" placeholder="kg" value="' + esc(i.goalWeight) + '"></div>';
    case 'meals': {
      const MD = [{ k: '3', label: '3 comidas', sub: 'Desayuno, almuerzo, cena' }, { k: '4', label: '4 comidas', sub: '+ 1 snack' }, { k: '5', label: '5 comidas', sub: '+ 2 snacks' }, { k: '6', label: '6 comidas', sub: 'Repartido en el día' }];
      return '<h3 class="wiz-q">¿Cuántas comidas al día haces?</h3><p class="wiz-help">Para ayudarte a repartir mejor la proteína y las calorías.</p>' +
        bigGrid(MD.map(x => plBig('mealsDay', x, i.mealsDay === x.k, '🍽️')).join(''));
    }
    case 'physique':
      return '<h3 class="wiz-q">¿Qué físico quieres?</h3><p class="wiz-help">El look al que apuntas. Guía tu entrenamiento.</p>' +
        bigGrid(PHYSIQUES.map(x => plBig('physique', x, i.physique === x.k, icoFor('physique', x.k))).join(''));
    case 'experience':
      return '<h3 class="wiz-q">¿Cuánta experiencia tienes en el gym?</h3><p class="wiz-help">Para darte consejos a tu nivel.</p>' +
        bigGrid(EXPERIENCE.map(x => plBig('experience', x, i.experience === x.k, icoFor('experience', x.k))).join(''));
    case 'trainDays':
      return '<h3 class="wiz-q">¿Cuántos días entrenas por semana?</h3><p class="wiz-help">Cuenta gym y deportes como artes marciales.</p>' +
        bigGrid(TRAINDAYS.map(x => plBig('trainDays', x, i.trainDays === x.k, icoFor('trainDays', x.k))).join(''));
    case 'activity':
      return '<h3 class="wiz-q">¿Qué tan activo eres en el día?</h3><p class="wiz-help">Sin contar el gym: tu movimiento normal.</p>' +
        bigGrid(ACTIVITY.map(x => plBig('activity', x, i.activity === x.k, icoFor('activity', x.k))).join(''));
    case 'measures':
      return '<h3 class="wiz-q">Medidas para tu % de grasa</h3><p class="wiz-help">Opcional. Si las llenas, estimamos tu grasa corporal (método US Navy). Puedes saltar este paso.</p>' +
        '<div class="grid2">' +
          '<div class="field"><label class="lbl" for="pl-waist">Cintura (cm)</label><input type="text" inputmode="decimal" id="pl-waist" data-pl="waist" autocomplete="off" value="' + esc(i.waist) + '"></div>' +
          '<div class="field"><label class="lbl" for="pl-neck">Cuello (cm)</label><input type="text" inputmode="decimal" id="pl-neck" data-pl="neck" autocomplete="off" value="' + esc(i.neck) + '"></div>' +
        '</div>' +
        '<div class="field"><label class="lbl" for="pl-hip">Cadera (cm) <small>· solo mujeres</small></label><input type="text" inputmode="decimal" id="pl-hip" data-pl="hip" autocomplete="off" value="' + esc(i.hip) + '"></div>' +
        '<p class="hint">Mide la cintura a la altura del ombligo y el cuello en su parte más delgada.</p>';
    case 'diet':
      return '<h3 class="wiz-q">¿Sigues alguna alimentación?</h3><p class="wiz-help">Opcional. Marca las que apliquen.</p>' +
        '<div class="toggles">' + DIETS.map(x => plTgl('diet', x, i.diet.indexOf(x.k) >= 0, true)).join('') + '</div>';
    case 'cond':
      return '<h3 class="wiz-q">¿Alguna condición de salud?</h3><p class="wiz-help">Opcional. Solo si está diagnosticada: cambia qué metas pone Ascend y cuáles deja a tu médico.</p>' +
        '<div class="toggles">' + CONDITIONS.map(x => plTgl('cond', x, i.cond.indexOf(x.k) >= 0, true)).join('') + '</div>';
  }
  return '';
}

function planStepErr(st, step) {
  const i = st.in;
  if (step === 'sex' && i.sex !== 'm' && i.sex !== 'f') return 'Elige una opción.';
  if (step === 'age') { const a = ageOn(i.birth, todayKey()); if (!i.birth || a == null || a < 5 || a > 120) return 'Pon una fecha de nacimiento válida.'; }
  if (step === 'body') {
    const h = parseNum(i.height), w = parseNum(i.weight);
    if (!(h >= 80 && h <= 230)) return 'Pon una estatura válida en cm (ej. 165).';
    if (!(w >= 20 && w <= 300)) return 'Pon un peso válido en kg (ej. 60).';
  }
  if (step === 'goal' && !i.goal) return 'Elige tu objetivo.';
  if (step === 'activity' && !i.activity) return 'Elige tu nivel de actividad.';
  return '';
}

function shPlanFormHTML(st) {
  const steps = planSteps();
  if (st.wiz == null) st.wiz = 0;
  if (st.wiz < 0) st.wiz = 0;
  if (st.wiz > steps.length - 1) st.wiz = steps.length - 1;
  const n = steps.length, cur = st.wiz, last = cur === n - 1;
  const pct = Math.round(((cur + 1) / n) * 100);
  return sheetTop('Tu plan') +
    '<div class="wiz-bar"><span style="width:' + pct + '%"></span></div>' +
    '<p class="wiz-step">Paso ' + (cur + 1) + ' de ' + n + '</p>' +
    '<form class="sh-form wiz" data-form="sh-plan" novalidate>' +
      '<div class="wiz-body">' + planStepHTML(st, steps[cur]) + '</div>' +
      '<p class="form-err" id="sh-err">' + esc(st.err || '') + '</p>' +
      '<div class="wiz-nav">' +
        (cur > 0 ? '<button type="button" class="btn sm quiet" data-act="pl-back">Atrás</button>' : '<span></span>') +
        (last
          ? '<button type="submit" class="btn" id="pl-calc">Ver mi plan ✨</button>'
          : '<button type="button" class="btn" data-act="pl-next">Siguiente →</button>') +
      '</div>' +
    '</form>';
}
function planRows(v, kinds) {
  const KW = { meta: '', max: ' · máx.', min: ' · mín.' };
  // Ocultar micronutrientes (zinc, calcio, vitaminas…) cuando no tienen número:
  // no es útil verlos todos como "Tu médico". Solo se muestran los macros y lo
  // que tu médico sí define (proteína, sodio) aunque vayan sin cifra.
  const rows = NUTRIENTS.filter(n => !(n.grp === 'micro' && v[n.k] == null))
    .map(n => [n.label + KW[kinds(n.k)], v[n.k] == null ? null : fmtNut(n.k, v[n.k]) + ' ' + n.unit]);
  rows.push(['Agua', v.water == null ? null : fmtInt(v.water) + ' ml'], ['Sueño', fmtNum(v.sleep, 1) + ' h'], ['Pasos', fmtInt(v.steps)]);
  return '<div class="prev-g">' + rows.map(x => '<span class="pv"><span>' + x[0] + '</span><b>' + (x[1] == null ? 'Tu médico' : x[1]) + '</b></span>').join('') + '</div>';
}
/* Cómo lograrlo: guía de entrenamiento y alimentación según el caso. */
function planHow(i, r) {
  const cond = k => (i.cond || []).indexOf(k) >= 0, goal = i.goal, how = [];
  how.push('Entrena fuerza 3 a 4 veces por semana con los básicos (sentadilla, peso muerto, press de banca, dominadas, remo) y sube peso o repeticiones cada semana: esa sobrecarga progresiva es lo que construye músculo.');
  const phy = {
    definido: 'Para un físico delgado y marcado: mantén la fuerza y suma algo de cardio o tu deporte. La definición (verte "rayado") aparece al bajar grasa con la alimentación de arriba, no haciendo mil abdominales.',
    vtaper: 'Para el look estético en "V": prioriza hombros (elevaciones laterales), espalda ancha (dominadas, jalones y remo) y mantén el abdomen y la cintura trabajados. Esos músculos son los que dan la forma de V de arriba ancho y cintura fina.',
    volumen: 'Para volumen y fuerza: enfócate en los compuestos pesados (sentadilla, peso muerto, press) con progresión, rangos de 6 a 12 repeticiones, y asegúrate de comer suficiente (tu superávit ya está en las calorías de arriba). Sin comer de más, el volumen no llega.',
    general: 'Para estar en forma general: combina fuerza de cuerpo completo, algo de cardio y buena alimentación. El equilibrio le gana a cualquier extremo y es lo más sostenible.'
  }[i.physique];
  if (phy) how.push(phy);
  if (goal === 'musculo' || goal === 'subir') how.push('Come un poco por encima de tu gasto (ya está en tus calorías de arriba) y prioriza proteína en cada comida: sin ese extra, el músculo no crece aunque entrenes.');
  else if (goal === 'bajar' && !r.teen) how.push('Mantén la fuerza mientras bajas: así pierdes grasa y no músculo. Suma pasos y algo de cardio.');
  else how.push('Con fuerza constante y buena alimentación tu cuerpo se recompone: menos grasa y más músculo con el tiempo.');
  how.push('Reparte la proteína en ' + (i.mealsDay ? 'tus ' + i.mealsDay : '3 o 4') + ' comidas del día (huevos, pollo, carne, pescado, lácteos, legumbres): el cuerpo la aprovecha mejor así que toda de golpe.');
  how.push('Suma 2 o 3 sesiones de cardio o de tu deporte por semana (las artes marciales cuentan) por el corazón y la resistencia.');
  how.push('Duerme de 8 a 9 horas: el músculo se repara y crece mientras duermes, no en el gimnasio.');
  if (r.teen) how.push('Estás creciendo: enfócate en comer suficiente y entrenar con buena técnica. Nada de dietas restrictivas ni de entrenar hasta reventarte.');
  if (cond('renal')) how.push('Por tu riñón: la proteína sale de la comida, repartida en el día. Nada de proteína en polvo, creatina ni "quemadores" o "pre-entrenos" sin el visto bueno de tu nefrólogo.');
  const exp = { nuevo: 'Como vas empezando: enfócate en aprender bien la técnica con pesos ligeros y máquinas antes de cargar pesado. Los primeros meses se progresa rápido, aprovéchalos.', medio: 'Con tu experiencia: lleva un registro de tus pesos y busca subir poco a poco (más peso o más repeticiones). Ahí está el progreso.', avanzado: 'A tu nivel: juega con el volumen y la intensidad por fases, cuida la técnica y el descanso entre series, y periodiza para seguir progresando.' }[i.experience];
  if (exp) how.push(exp);
  if (i.trainDays === 'd0') how.push('Si casi no entrenas, empieza con 2 o 3 días por semana: es suficiente para ver cambios y es fácil de sostener.');
  else if (i.trainDays === 'd6') how.push('Entrenas casi todos los días: cuida el descanso y el sueño, y deja al menos 1 día suave para no sobreentrenarte ni lesionarte.');
  how.push('Sé constante: 8 semanas de entreno regular pesan más que cualquier semana perfecta suelta. Mide tu progreso por la fuerza que subes, no solo por la báscula.');
  return how;
}
function bodyfatBand(bf, sex, teen) {
  if (bf == null) return '';
  let cat;
  if (sex === 'm') cat = bf < 6 ? 'esencial' : bf < 14 ? 'atlético' : bf < 18 ? 'en forma' : bf < 25 ? 'promedio' : 'alto';
  else cat = bf < 14 ? 'esencial' : bf < 21 ? 'atlético' : bf < 25 ? 'en forma' : bf < 32 ? 'promedio' : 'alto';
  return '<div class="prev"><p class="sh-sec">Grasa corporal (estimada)</p>' +
    '<div class="plan-top"><span class="big">' + fmtNum(bf, 1, 1) + '%</span><span class="unit">' + cat + '</span></div>' +
    '<p class="hint">Estimación con el método US Navy (cintura y cuello). Es aproximada y cambia con cómo midas; ' +
    (teen ? 'en personas que aún crecen varía mucho, así que tómala como referencia, no como una nota. ' : '') +
    'Úsala para ver tu tendencia en el tiempo, no para obsesionarte con un número.</p></div>';
}
function shPlanResultHTML(st) {
  const r = st.res, i = st.in;
  const kinds = k => (k === 'p' ? ((i.cond || []).indexOf('renal') >= 0 ? 'max' : 'min') : k === 'kcal' ? (i.goal === 'bajar' && !r.teen ? 'max' : 'meta') : GOAL_KIND[k]);
  return sheetTop('Tu plan', true) +
    '<p class="plan-sub">' + esc(goalLabel(i.goal)) + ' · ' + r.age + ' años · ' + esc(numText(r1(parseNum(i.height)))) + ' cm · ' + esc(numText(r1(parseNum(i.weight)))) + ' kg</p>' +
    (r.hideCal || r.hideKcal ? '' : '<div class="plan-top"><span class="big">' + fmtInt(r.kcal) + '</span><span class="unit">kcal al día</span></div>' +
      '<p class="hint">Tu gasto estimado es de ' + fmtInt(r.maint) + ' kcal al día.</p>') +
    '<div class="prev"><p class="sh-sec">Tus metas diarias</p>' + planRows({ ...r, water: r.water, sleep: r.sleep, steps: r.steps }, kinds) + '</div>' +
    bodyfatBand(r.bodyfat, i.sex, r.teen) +
    '<ul class="plan-notes">' + r.notes.map(n => '<li>' + esc(n) + '</li>').join('') + '</ul>' +
    '<div class="prev"><p class="sh-sec">Cómo lograrlo</p><ul class="plan-notes">' + planHow(i, r).map(n => '<li>' + esc(n) + '</li>').join('') + '</ul></div>' +
    '<form class="sh-form" data-form="sh-plansave" novalidate>' +
      '<p class="form-err" id="sh-err">' + esc(st.err || '') + '</p>' +
      '<button type="submit" class="btn" id="pl-save"' + (S.readonly ? ' disabled' : '') + '>Guardar mi plan</button>' +
    '</form>' +
    '<p class="hint">Son estimaciones con fórmulas de referencia (IOM para adolescentes, Mifflin-St Jeor para adultos, topes de la OMS). No reemplazan a tu médico ni a tu nutricionista.</p>';
}
function shPlanHTML(st) { return st.step === 'result' && st.res ? shPlanResultHTML(st) : shPlanFormHTML(st); }
function submitPlanForm() {
  const st = S.sheet;
  if (!st || st.kind !== 'plan') return;
  for (const f of ['birth', 'height', 'weight', 'waist', 'neck', 'hip']) { const el = document.getElementById('pl-' + f); if (el) st.in[f] = el.value; }
  const r = computePlan(st.in);
  if (r.err) { sheetErr(st, r.err); return; }
  st.res = r;
  goStep('result');
}
function savePlan() {
  const st = S.sheet;
  if (!st || st.kind !== 'plan' || !st.res || S.readonly) return;
  if (!S.loaded.profile || !S.loaded.settings || !S.loaded.measures) { sheetErr(st, 'Todavía se están cargando tus datos. Intenta en unos segundos.'); return; }
  const r = st.res, i = st.in, tk = todayKey();
  S.profile = Object.assign({}, S.profile, {
    sex: i.sex, birth: i.birth, goal: i.goal, pace: i.pace, activity: i.activity,
    diet: i.diet.slice(), cond: i.cond.slice(), physique: i.physique, experience: i.experience, trainDays: i.trainDays, mealsDay: i.mealsDay || null, goalWeight: (Number(parseNum(i.goalWeight)) > 0 ? Math.round(parseNum(i.goalWeight) * 10) / 10 : null), onboarded: true,
    plan: { at: tk, maint: r.maint, kcal: r.kcal == null ? null : r.kcal }
  });
  saveProfile();
  const w = r1(parseNum(i.weight)), h = r1(parseNum(i.height));
  const extra = {};
  const waist = r1(parseNum(i.waist)), neck = r1(parseNum(i.neck)), hip = r1(parseNum(i.hip));
  if (waist > 0) extra.waist = waist;
  if (neck > 0) extra.neck = neck;
  if (hip > 0) extra.hip = hip;
  if (r.bodyfat != null) extra.bodyfat = r.bodyfat;
  const needM = latestOn('weight', tk) !== w || latestOn('height', tk) !== h || Object.keys(extra).length;
  if (needM) {
    const ex = S.measures.find(m => m.date === tk);
    if (ex) { Object.assign(ex, { weight: w, height: h }, extra); putDoc('measures/' + ex.id, strip(ex)); }
    else {
      const id = store.newId('measures'), data = Object.assign({ date: tk, weight: w, height: h, createdAt: Date.now() }, extra);
      S.measures.push(Object.assign({ id }, data));
      S.measures.sort(byDate);
      putDoc('measures/' + id, data);
    }
  }
  const nutri = Object.assign({}, S.settings.nutri);
  for (const k of NK) {
    if (r[k] != null) nutri[k] = r[k];
    else if ((r.clear || []).indexOf(k) >= 0) delete nutri[k];
  }
  S.settings.nutri = nutri;
  if (r.water != null) S.settings.waterGoal = r.water;
  S.settings.sleepGoal = r.sleep;
  S.settings.stepGoal = r.steps;
  saveSettings();
  closeSheet();
  if (S.tab !== 'guia') setTab('guia'); else renderGuia();
  toast('Plan guardado. Tus metas ya aparecen en Hoy.');
}

/* ---------- pestaña Plan ---------- */
function planCardHTML() {
  const p = prof(), dis = S.readonly || !S.loaded.profile ? ' disabled' : '';
  if (!profileGoal()) {
    return '<section class="card" id="card-plan"><div class="card-h"><h2>Arma tu plan</h2></div>' +
      '<p class="prose">Responde unas preguntas y Ascend calcula tus metas de calorías, nutrientes, agua, sueño y pasos según tu edad, tu cuerpo y tu objetivo.</p>' +
      '<button type="button" class="btn" id="plan-start" data-act="plan-open"' + dis + '>Empezar</button></section>';
  }
  const s = S.settings, g = s.nutri || {};
  const v = { water: s.waterGoal, sleep: s.sleepGoal, steps: s.stepGoal || null };
  for (const k of NK) v[k] = g[k] == null ? null : g[k];
  const rows = NUTRIENTS.filter(n => v[n.k] != null).map(n => [n.label + ({ meta: '', max: ' · máx.', min: ' · mín.' })[goalKind(n.k)], fmtNut(n.k, v[n.k]) + ' ' + n.unit]);
  rows.push(['Agua', fmtInt(v.water) + ' ml'], ['Sueño', fmtNum(v.sleep, 1) + ' h']);
  if (v.steps) rows.push(['Pasos', fmtInt(v.steps)]);
  const extra = [labelsOf(ACTIVITY, [p.activity]).map(x => 'actividad ' + x.toLowerCase()).join(''), labelsOf(DIETS, p.diet).join(', ').toLowerCase()].filter(Boolean).join(' · ');
  return '<section class="card" id="card-plan"><div class="card-h"><h2>Tu plan</h2><span class="meta">' + esc(goalLabel(p.goal)) + '</span></div>' +
    (extra ? '<p class="plan-sub">' + esc(extra.charAt(0).toUpperCase() + extra.slice(1)) + (p.plan && p.plan.at ? ' · calculado el ' + fmtShort(p.plan.at) : '') + '</p>' : '') +
    '<div class="prev-g plan-g">' + rows.map(x => '<span class="pv"><span>' + x[0] + '</span><b>' + x[1] + '</b></span>').join('') + '</div>' +
    (hasCond('tca') ? '<p class="hint">Sin metas de calorías: tu equipo de salud las define contigo.</p>' : '') +
    '<div class="row plan-actions"><button type="button" class="btn sm" id="plan-redo" data-act="plan-open"' + dis + '>Renovar mis objetivos</button><button type="button" class="btn sm quiet" id="plan-adjust" data-go="ajustes">Ajustar a mano</button></div></section>';
}
function tipsHTML() {
  const g = profileGoal(), age = userAge(), teen = age != null && age < 18;
  const T = [
    ['Medio plato de verduras', 'En almuerzo y cena: la mitad verdura, un cuarto proteína y un cuarto arroz, papa, plátano o similar.'],
    ['Agua como bebida principal', 'Gaseosas y jugos con azúcar suman calorías sin llenarte.'],
    ['Sueño', teen ? 'Entre 8 y 10 horas: a tu edad el cuerpo crece y se recupera durmiendo.' : 'Entre 7 y 9 horas; dormir poco aumenta el hambre al día siguiente.'],
    ['Movimiento', teen ? '60 minutos de actividad al día, con ejercicio fuerte 3 veces por semana.' : '150 minutos a la semana de actividad moderada y fuerza 2 días.']
  ];
  if (g === 'bajar' && !teen) T.push(['Déficit pequeño y constante', 'Entre 0,25 y 0,5 kg por semana se sostiene mejor que una dieta estricta.'], ['Proteína en cada comida', 'Te llena más y cuida el músculo mientras bajas.']);
  if (g === 'bajar' && teen) T.push(['Hábitos antes que dieta', 'Mientras creces, mejora lo que comes sin restringir calorías; tu pediatra te guía si necesitas bajar.']);
  if (g === 'subir') T.push(['Grasas buenas para sumar', 'Aceite de oliva, aguacate, frutos secos y mantequilla de maní suben calorías sin llenarte tanto.'], ['Batidos', 'Leche, fruta, avena y mantequilla de maní. Están listos en Hoy → Agregar → Comidas frecuentes.'], ['No te saltes comidas', 'Tres comidas y dos o tres refrigerios al día.']);
  if (g === 'musculo') T.push(['Fuerza 3 a 4 veces por semana', 'El músculo crece con el entrenamiento; la comida le da el material.'], ['Proteína repartida', 'Tres o cuatro comidas con proteína rinden más que una sola grande.']);
  if (g === 'mantener') T.push(['Pésate cada semana', 'Si subes o bajas más de 1 kg en un mes sin buscarlo, recalcula tu plan.']);
  if (teen) T.push(['Nada de suplementos de gimnasio', 'Proteína en polvo, creatina o quemadores, solo si tu médico los indica.']);
  if (hasDiet('sin_gluten')) T.push(['Busca el sello «sin gluten»', 'En avena, panes, pastas y galletas: la avena común suele contaminarse con trigo.']);
  if (hasDiet('vegetariana')) T.push(['Proteína vegetal', 'Combina legumbres con cereales y pregunta a tu médico por la vitamina B12.']);
  if (hasDiet('sin_lactosa')) T.push(['Calcio sin lactosa', 'La leche y el yogur deslactosados conservan el calcio.']);
  if ((prof().cond || []).length) T.push(['Tu médico va primero', 'Con una condición de salud, las cifras de tu médico mandan sobre las de Ascend.']);
  if (hasCond('tca')) T.push(['Tu bienestar primero', 'Si registrar comida te genera ansiedad, deja esa parte y usa Ascend para medicamentos, sueño y citas.']);
  return '<section class="card" id="card-tips"><div class="card-h"><h2>Lo básico</h2></div><ul class="rules">' +
    T.map(t => '<li><strong>' + esc(t[0]) + '</strong><span>' + esc(t[1]) + '</span></li>').join('') + '</ul></section>';
}
