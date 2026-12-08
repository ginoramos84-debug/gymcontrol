// ============================================================================
// CONFIGURAÇÃO DO SUPABASE — PROJECT URL & PUBLISHABLE KEY
// ============================================================================
const SUPABASE_URL = "https://ixjboxwderwkpplznaaa.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_54UEzsED6kb-T-f-fa6tlQ_YfN1064-";

const NUMERO_MPESA_ADMIN = "846759324";
const NUMERO_EMOLA_ADMIN = "875096046";
const VALOR_RENOVACAO_MT = 170;
// ============================================================================

let supabaseClient = null;
try {
  const urlLimpa = String(SUPABASE_URL || "").trim();
  const chaveLimpa = String(SUPABASE_ANON_KEY || "").trim();
  const urlValida = /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(urlLimpa) || (/^https?:\/\/.+/i.test(urlLimpa) && !urlLimpa.includes("COLA_AQUI") && !urlLimpa.includes("]("));
  const chaveValida = chaveLimpa.length > 10 && !chaveLimpa.includes("COLA_AQUI");

  if (window.supabase && typeof window.supabase.createClient === "function" && urlValida && chaveValida) {
    supabaseClient = window.supabase.createClient(urlLimpa, chaveLimpa);
  }
} catch (err) {
  console.warn("Supabase não inicializado:", err.message);
  supabaseClient = null;
}

// 1. INICIALIZAR A BASE DE DADOS OFFLINE (IndexedDB via Dexie)
const db = new Dexie("GymControlOfflineDB");

db.version(3).stores({
  config: "id",
  contas_locais: "gymId, identificador, nome",
  alunos: "++id, uid, gymId, nome, telefone, plano, dataExpiracao, sincronizado",
  pagamentos: "++id, uid, gymId, alunoUid, alunoId, dataHora, valor, metodo, sincronizado",
  checkins: "++id, uid, gymId, alunoUid, alunoId, alunoNome, plano, dataHora, sincronizado"
}).upgrade(async (tx) => {
  const cfg = await tx.table("config").get("academia_principal");
  const gymId = cfg?.gymId || "";

  if (cfg && cfg.gymId) {
    await tx.table("contas_locais").put({
      ...cfg,
      identificador: normalizarIdentificador(cfg.telefone || "")
    });
  }

  await tx.table("alunos").toCollection().modify((a) => {
    if (!a.uid) a.uid = crypto.randomUUID ? crypto.randomUUID() : `al-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (!a.gymId && gymId) a.gymId = gymId;
    if (a.sincronizado === undefined) a.sincronizado = 0;
  });

  await tx.table("pagamentos").toCollection().modify((p) => {
    if (!p.uid) p.uid = crypto.randomUUID ? crypto.randomUUID() : `pg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (!p.gymId && gymId) p.gymId = gymId;
    if (!p.dataHora && p.data) p.dataHora = typeof p.data === "number" ? p.data : new Date(p.data).getTime();
    if (p.sincronizado === undefined) p.sincronizado = 0;
  });

  await tx.table("checkins").toCollection().modify((c) => {
    if (!c.uid) c.uid = crypto.randomUUID ? crypto.randomUUID() : `ch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (!c.gymId && gymId) c.gymId = gymId;
    if (!c.dataHora && c.data_hora) c.dataHora = typeof c.data_hora === "number" ? c.data_hora : new Date(c.data_hora).getTime();
    if (c.sincronizado === undefined) c.sincronizado = 0;
  });
});

const SEGREDO_MESTRE = "GYM_MOZ_2026_SECRETO";
const CHAVE_SESSAO_LOCAL = "gymcontrol_sessao_autenticada";
let filtroAtualAlunos = "todos";

// Locks anti-duplicação para formulários críticos
let aGuardarAluno = false;
let aRenovarAluno = false;
let aGuardarPrecos = false;
let aProcessarQR = false;

function gerarUidUnico(prefixo = "item") {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${prefixo}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function gerarHashSenha(senha) {
  const encoder = new TextEncoder();
  const data = encoder.encode(`${senha}|${SEGREDO_MESTRE}`);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function normalizarIdentificador(valor) {
  const limpo = String(valor || "").trim().toLowerCase();
  if (!limpo) return "";
  if (limpo.includes("@")) return limpo.replace(/\s+/g, "");

  let digits = limpo.replace(/\D/g, "");
  if (digits.startsWith("258") && digits.length > 9) {
    digits = digits.slice(3);
  }
  return digits || limpo.replace(/\s+/g, "");
}

function normalizarTelefone(valor) {
  return normalizarIdentificador(valor);
}

function normalizarNomeComparacao(valor) {
  return String(valor || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

async function guardarContaAtiva(contaObj) {
  const ident = normalizarIdentificador(contaObj.telefone || contaObj.identificador || "");
  const contaCompleta = {
    ...contaObj,
    id: "academia_principal",
    telefone: ident,
    identificador: ident,
    precos: contaObj.precos || { diario: 100, semanal: 500, mensal: 1500 },
    chavesUsadas: Array.isArray(contaObj.chavesUsadas) ? contaObj.chavesUsadas : []
  };

  await db.config.put(contaCompleta);
  if (contaCompleta.gymId) {
    await db.contas_locais.put({
      ...contaCompleta,
      id: contaCompleta.gymId
    });
  }
  return contaCompleta;
}

async function obterContaPorGymId(gymId) {
  if (!gymId) return null;
  const cfg = await db.config.get("academia_principal");
  if (cfg && cfg.gymId === gymId) return cfg;
  return (await db.contas_locais.get(gymId)) || null;
}

async function encontrarContaLocalPorIdentificador(identificador) {
  const alvo = normalizarIdentificador(identificador);
  if (!alvo) return null;

  const todas = await db.contas_locais.toArray();
  const encontrada = todas.find((c) => {
    const idConta = normalizarIdentificador(c.identificador || c.telefone || "");
    return idConta === alvo || String(c.telefone || "").trim().toLowerCase() === String(identificador || "").trim().toLowerCase();
  });
  if (encontrada) return encontrada;

  const cfg = await db.config.get("academia_principal");
  if (cfg) {
    const idCfg = normalizarIdentificador(cfg.identificador || cfg.telefone || "");
    if (idCfg === alvo || String(cfg.telefone || "").trim().toLowerCase() === String(identificador || "").trim().toLowerCase()) {
      return cfg;
    }
  }
  return null;
}

// Helper para chamadas de rede não bloqueantes com timeout
async function comTimeout(promise, ms = 5000) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Tempo limite excedido")), ms);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

// Garante isolamento total entre contas no dispositivo local
async function limparDadosLocaisDeOutraConta(gymIdAtivo) {
  window.pagamentosCache = [];
  window.checkinsCache = [];

  if (!gymIdAtivo) return;

  await db.alunos.filter(a => a.gymId && a.gymId !== gymIdAtivo).delete();
  await db.pagamentos.filter(p => p.gymId && p.gymId !== gymIdAtivo).delete();
  await db.checkins.filter(c => c.gymId && c.gymId !== gymIdAtivo).delete();
}

function alternarAbaAuth(aba) {
  const formLogin = document.getElementById("form-login");
  const formSignup = document.getElementById("form-academia");
  const formRecuperar = document.getElementById("form-recuperar-pin");
  const btnLogin = document.getElementById("btn-auth-login");
  const btnSignup = document.getElementById("btn-auth-signup");
  const msgErro = document.getElementById("msg-erro-auth");

  if (msgErro) {
    msgErro.classList.add("hidden");
    msgErro.classList.remove("text-teal-400");
    msgErro.classList.add("text-rose-400");
  }

  formLogin?.classList.add("hidden");
  formSignup?.classList.add("hidden");
  formRecuperar?.classList.add("hidden");

  if (aba === "signup") {
    formSignup?.classList.remove("hidden");
    if (btnSignup) btnSignup.className = "py-2.5 rounded-xl text-xs font-extrabold transition bg-teal-400 text-slate-950 shadow";
    if (btnLogin) btnLogin.className = "py-2.5 rounded-xl text-xs font-bold transition text-slate-400 hover:text-white";
  } else if (aba === "recuperar") {
    formRecuperar?.classList.remove("hidden");
    if (btnLogin) btnLogin.className = "py-2.5 rounded-xl text-xs font-bold transition text-slate-400 hover:text-white";
    if (btnSignup) btnSignup.className = "py-2.5 rounded-xl text-xs font-bold transition text-slate-400 hover:text-white";

    const telLogin = document.getElementById("login-identificador")?.value?.trim();
    const inputRecTel = document.getElementById("rec-telefone");
    if (telLogin && inputRecTel && !inputRecTel.value) {
      inputRecTel.value = telLogin;
    }
  } else {
    formLogin?.classList.remove("hidden");
    if (btnLogin) btnLogin.className = "py-2.5 rounded-xl text-xs font-extrabold transition bg-teal-400 text-slate-950 shadow";
    if (btnSignup) btnSignup.className = "py-2.5 rounded-xl text-xs font-bold transition text-slate-400 hover:text-white";
  }
}

function exibirErroAuth(msg, sucesso = false) {
  const el = document.getElementById("msg-erro-auth");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden", "text-rose-400", "text-teal-400");
  el.classList.add(sucesso ? "text-teal-400" : "text-rose-400");
}

function alternarFormAluno(forcarEstado) {
  const box = document.getElementById("box-cadastro-aluno");
  const btn = document.getElementById("btn-abrir-form-aluno");
  if (!box) return;

  const deveAbrir = typeof forcarEstado === "boolean"
    ? forcarEstado
    : box.classList.contains("hidden");

  if (deveAbrir) {
    box.classList.remove("hidden");
    if (btn) btn.textContent = "−";
    const inputNome = document.getElementById("aluno-nome");
    if (inputNome) inputNome.focus();
  } else {
    box.classList.add("hidden");
    if (btn) btn.textContent = "+";
  }
}

// ============================================================================
// NAVEGAÇÃO ENTRE ABAS & MENU LATERAL MOBILE
// ============================================================================
const TITULOS_ABAS = {
  "aba-inicio": "Início & Check-in",
  "aba-alunos": "Gestão de Alunos",
  "aba-historico-treinos": "Histórico de Treinos",
  "aba-caixa": "Caixa & Relatórios",
  "aba-definicoes": "Definições & Backup"
};

function mudarAba(idAba) {
  const todasAbas = [
    "aba-inicio",
    "aba-alunos",
    "aba-historico-treinos",
    "aba-caixa",
    "aba-definicoes"
  ];

  todasAbas.forEach((id) => {
    const sec = document.getElementById(id);
    if (sec) {
      if (id === idAba) sec.classList.remove("hidden");
      else sec.classList.add("hidden");
    }

    const btnSide = document.getElementById(`btn-${id}`);
    if (btnSide) {
      btnSide.className = id === idAba
        ? "w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-sm font-extrabold transition bg-teal-400 text-slate-950 text-left"
        : "w-full flex items-center gap-3 px-3.5 py-2.5 rounded-2xl text-sm font-semibold transition text-slate-300 hover:bg-[#12222f] hover:text-white text-left";
    }

    const btnMob = document.getElementById(`mob-${id}`);
    if (btnMob) {
      btnMob.className = id === idAba
        ? "flex flex-col items-center justify-center py-1.5 rounded-2xl text-[10px] font-extrabold bg-teal-400 text-slate-950 transition"
        : "flex flex-col items-center justify-center py-1.5 rounded-2xl text-[10px] font-semibold text-slate-400 transition";
    }
  });

  const elTitulo = document.getElementById("titulo-secao-atual");
  if (elTitulo && TITULOS_ABAS[idAba]) {
    elTitulo.textContent = TITULOS_ABAS[idAba];
  }

  toggleMenuLateral(false);

  if (idAba === "aba-historico-treinos") {
    carregarHistoricoTreinos();
  } else if (idAba === "aba-caixa") {
    carregarAlunosEstatisticasCaixa();
    carregarRelatoriosFinanceiros();
  }
}

function toggleMenuLateral(forcarEstado) {
  const aside = document.getElementById("menu-lateral");
  const backdrop = document.getElementById("menu-backdrop");
  if (!aside) return;

  const abrir = typeof forcarEstado === "boolean"
    ? forcarEstado
    : aside.classList.contains("-translate-x-full");

  if (abrir) {
    aside.classList.remove("-translate-x-full");
    backdrop?.classList.remove("hidden");
  } else {
    aside.classList.add("-translate-x-full");
    backdrop?.classList.add("hidden");
  }
}

async function sincronizarManualAgora() {
  if (!navigator.onLine || !supabaseClient) {
    alert("Estás sem ligação à internet. Os dados continuam guardados localmente no dispositivo.");
    return;
  }

  try {
    const gymId = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId;
    if (!gymId) return;
    let academia = await obterContaPorGymId(gymId);
    if (!academia) return;
    academia = await comTimeout(sincronizarLicencaNuvem(academia), 5000);
    await comTimeout(puxarDadosContaDaNuvem(academia.gymId), 6000);
    await atualizarTudo();
    alert("Sincronização com a nuvem concluída!");
  } catch (err) {
    console.warn("Erro na sincronização manual:", err);
    alert("Ligação lenta ou instável. Os dados continuam guardados localmente.");
  }
}

// ============================================================================
// SINCRONIZAÇÃO BIDIRECIONAL SUPABASE <-> DEXIE (POR gym_id)
// ============================================================================
function calcularEstadoAluno(dataExpiracao) {
  const agora = Date.now();
  const tresDiasEmMs = 3 * 24 * 60 * 60 * 1000;
  if (dataExpiracao < agora) return "expirado";
  if (dataExpiracao <= agora + tresDiasEmMs) return "expira_em_breve";
  return "ativo";
}

function formatarDataIso(timestampMs) {
  const d = new Date(timestampMs || Date.now());
  return d.toISOString().slice(0, 10);
}

async function enviarAlunoParaNuvem(aluno) {
  if (!supabaseClient || !navigator.onLine || !aluno?.gymId) return false;
  try {
    const uid = aluno.uid || gerarUidUnico("aluno");
    const payload = {
      id: uid,
      gym_id: aluno.gymId,
      nome: aluno.nome,
      telefone: aluno.telefone || "",
      plano: aluno.plano || "mensal",
      validade: formatarDataIso(aluno.dataExpiracao),
      estado: calcularEstadoAluno(aluno.dataExpiracao),
      atualizado_em: new Date().toISOString()
    };

    const { error } = await comTimeout(
      supabaseClient.from("alunos").upsert(payload, { onConflict: "id" }),
      4000
    );

    if (error) {
      console.warn("Erro ao sincronizar aluno na nuvem:", error.message);
      return false;
    }

    if (aluno.id) {
      await db.alunos.update(aluno.id, { uid, sincronizado: 1 });
    }
    return true;
  } catch {
    return false;
  }
}

async function enviarPagamentoParaNuvem(pagamento, alunoUid = null) {
  if (!supabaseClient || !navigator.onLine || !pagamento?.gymId) return false;
  try {
    const uid = pagamento.uid || gerarUidUnico("pag");
    const payload = {
      id: uid,
      gym_id: pagamento.gymId,
      aluno_id: alunoUid || pagamento.alunoUid || null,
      valor: Number(pagamento.valor || 0),
      data_pagamento: new Date(pagamento.dataHora || Date.now()).toISOString(),
      metodo: pagamento.metodo || "Dinheiro",
      atualizado_em: new Date().toISOString()
    };

    const { error } = await comTimeout(
      supabaseClient.from("pagamentos").upsert(payload, { onConflict: "id" }),
      4000
    );

    if (error) {
      console.warn("Erro ao sincronizar pagamento na nuvem:", error.message);
      return false;
    }

    if (pagamento.id) {
      await db.pagamentos.update(pagamento.id, { uid, sincronizado: 1 });
    }
    return true;
  } catch {
    return false;
  }
}

async function enviarCheckinParaNuvem(checkin, alunoUid = null) {
  if (!supabaseClient || !navigator.onLine || !checkin?.gymId) return false;
  try {
    const uid = checkin.uid || gerarUidUnico("chk");
    const payload = {
      id: uid,
      gym_id: checkin.gymId,
      aluno_id: alunoUid || checkin.alunoUid || null,
      nome_aluno: checkin.alunoNome || "Aluno",
      plano: checkin.plano || null,
      data_hora: new Date(checkin.dataHora || Date.now()).toISOString(),
      atualizado_em: new Date().toISOString()
    };

    const { error } = await comTimeout(
      supabaseClient.from("treinos").upsert(payload, { onConflict: "id" }),
      4000
    );

    if (error) {
      console.warn("Erro ao sincronizar treino na nuvem:", error.message);
      return false;
    }

    if (checkin.id) {
      await db.checkins.update(checkin.id, { uid, sincronizado: 1 });
    }
    return true;
  } catch {
    return false;
  }
}

async function sincronizarPendentesNuvem(gymId) {
  if (!supabaseClient || !navigator.onLine || !gymId) return;

  const alunosPendentes = await db.alunos
    .filter(a => a.gymId === gymId && a.sincronizado !== 1)
    .toArray();
  for (const aluno of alunosPendentes) {
    await enviarAlunoParaNuvem(aluno);
  }

  const pagamentosPendentes = await db.pagamentos
    .filter(p => p.gymId === gymId && p.sincronizado !== 1)
    .toArray();
  for (const pag of pagamentosPendentes) {
    await enviarPagamentoParaNuvem(pag);
  }

  const checkinsPendentes = await db.checkins
    .filter(c => c.gymId === gymId && c.sincronizado !== 1)
    .toArray();
  for (const chk of checkinsPendentes) {
    await enviarCheckinParaNuvem(chk);
  }
}

async function puxarDadosContaDaNuvem(gymId) {
  if (!supabaseClient || !navigator.onLine || !gymId) return;

  try {
    await sincronizarPendentesNuvem(gymId);

    const [resAlunos, resPagamentos, resTreinos] = await Promise.all([
      supabaseClient.from("alunos").select("*").eq("gym_id", gymId),
      supabaseClient.from("pagamentos").select("*").eq("gym_id", gymId),
      supabaseClient.from("treinos").select("*").eq("gym_id", gymId)
    ]);

    const mapaAlunoUidParaLocalId = new Map();

    if (!resAlunos.error && Array.isArray(resAlunos.data)) {
      const locaisAlunos = await db.alunos.filter(a => a.gymId === gymId).toArray();
      const porUid = new Map(locaisAlunos.filter(a => a.uid).map(a => [a.uid, a]));

      for (const rem of resAlunos.data) {
        const expiraMs = rem.validade
          ? new Date(`${String(rem.validade).slice(0, 10)}T23:59:59`).getTime()
          : Date.now();
        const criadoMs = rem.criado_em ? new Date(rem.criado_em).getTime() : Date.now();

        const existente = porUid.get(rem.id);
        if (existente) {
          await db.alunos.update(existente.id, {
            uid: rem.id,
            gymId,
            nome: rem.nome,
            telefone: rem.telefone || "",
            plano: rem.plano || "mensal",
            dataExpiracao: expiraMs,
            sincronizado: 1
          });
          mapaAlunoUidParaLocalId.set(rem.id, existente.id);
        } else {
          const novoId = await db.alunos.add({
            uid: rem.id,
            gymId,
            nome: rem.nome,
            telefone: rem.telefone || "",
            plano: rem.plano || "mensal",
            dataCadastro: criadoMs,
            dataExpiracao: expiraMs,
            sincronizado: 1
          });
          mapaAlunoUidParaLocalId.set(rem.id, novoId);
        }
      }
    }

    const todosAlunosGym = await db.alunos.filter(a => a.gymId === gymId).toArray();
    const mapaNomeAluno = new Map(todosAlunosGym.map(a => [a.uid, a]));

    if (!resPagamentos.error && Array.isArray(resPagamentos.data)) {
      const locaisPag = await db.pagamentos.filter(p => p.gymId === gymId).toArray();
      const porUid = new Map(locaisPag.filter(p => p.uid).map(p => [p.uid, p]));

      for (const rem of resPagamentos.data) {
        const dataMs = rem.data_pagamento ? new Date(rem.data_pagamento).getTime() : Date.now();
        const alunoRef = rem.aluno_id ? mapaNomeAluno.get(rem.aluno_id) : null;
        const alunoLocalId = rem.aluno_id ? (mapaAlunoUidParaLocalId.get(rem.aluno_id) || null) : null;

        const existente = porUid.get(rem.id);
        if (existente) {
          await db.pagamentos.update(existente.id, {
            uid: rem.id,
            gymId,
            alunoUid: rem.aluno_id || null,
            alunoId: alunoLocalId,
            alunoNome: alunoRef?.nome || existente.alunoNome || "Aluno",
            plano: alunoRef?.plano || existente.plano || "mensal",
            valor: Number(rem.valor || 0),
            metodo: rem.metodo || "Dinheiro",
            dataHora: dataMs,
            sincronizado: 1
          });
        } else {
          await db.pagamentos.add({
            uid: rem.id,
            gymId,
            alunoUid: rem.aluno_id || null,
            alunoId: alunoLocalId,
            alunoNome: alunoRef?.nome || "Aluno",
            plano: alunoRef?.plano || "mensal",
            valor: Number(rem.valor || 0),
            metodo: rem.metodo || "Dinheiro",
            dataHora: dataMs,
            sincronizado: 1
          });
        }
      }
    }

    if (!resTreinos.error && Array.isArray(resTreinos.data)) {
      const locaisChk = await db.checkins.filter(c => c.gymId === gymId).toArray();
      const porUid = new Map(locaisChk.filter(c => c.uid).map(c => [c.uid, c]));

      for (const rem of resTreinos.data) {
        const dataMs = rem.data_hora ? new Date(rem.data_hora).getTime() : Date.now();
        const alunoLocalId = rem.aluno_id ? (mapaAlunoUidParaLocalId.get(rem.aluno_id) || null) : null;

        const existente = porUid.get(rem.id);
        if (existente) {
          await db.checkins.update(existente.id, {
            uid: rem.id,
            gymId,
            alunoUid: rem.aluno_id || null,
            alunoId: alunoLocalId,
            alunoNome: rem.nome_aluno || existente.alunoNome || "Aluno",
            plano: rem.plano || existente.plano || null,
            dataHora: dataMs,
            sincronizado: 1
          });
        } else {
          await db.checkins.add({
            uid: rem.id,
            gymId,
            alunoUid: rem.aluno_id || null,
            alunoId: alunoLocalId,
            alunoNome: rem.nome_aluno || "Aluno",
            plano: rem.plano || null,
            dataHora: dataMs,
            sincronizado: 1
          });
        }
      }
    }
  } catch (err) {
    console.warn("Sincronização offline ignorada:", err?.message);
  }
}

window.addEventListener("online", async () => {
  try {
    const gymId = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId;
    let academia = await obterContaPorGymId(gymId);
    if (academia?.gymId) {
      academia = await sincronizarLicencaNuvem(academia);
      await puxarDadosContaDaNuvem(academia.gymId);
      if (typeof atualizarTudo === "function") {
        await atualizarTudo();
      }
    }
  } catch (err) {
    console.warn("Erro ao sincronizar ao voltar online:", err);
  }
});

async function sincronizarLicencaNuvem(academiaLocal) {
  if (!supabaseClient || !navigator.onLine || !academiaLocal?.gymId) return academiaLocal;

  try {
    const { data, error } = await supabaseClient
      .from("academias")
      .select("gym_id, nome_academia, responsavel, telefone, licenca_expira_em")
      .eq("gym_id", academiaLocal.gymId)
      .maybeSingle();

    if (error || !data) return academiaLocal;

    const expiraMs = new Date(data.licenca_expira_em).getTime();
    const atualizada = {
      ...academiaLocal,
      nome: data.nome_academia,
      responsavel: data.responsavel,
      licencaExpiraEm: Number.isFinite(expiraMs) ? expiraMs : academiaLocal.licencaExpiraEm
    };

    return await guardarContaAtiva(atualizada);
  } catch {
    return academiaLocal;
  }
}

// 2. FUNÇÃO PRINCIPAL QUE ARRANCA QUANDO O APP ABRE (100% COMPATÍVEL OFFLINE)
async function iniciarApp() {
  try {
    const elMpesa = document.getElementById("info-mpesa");
    const elEmola = document.getElementById("info-emola");
    if (elMpesa) elMpesa.textContent = NUMERO_MPESA_ADMIN;
    if (elEmola) elEmola.textContent = NUMERO_EMOLA_ADMIN;

    const sessaoAtiva = localStorage.getItem(CHAVE_SESSAO_LOCAL);
    let academia = sessaoAtiva ? await obterContaPorGymId(sessaoAtiva) : null;

    if (!sessaoAtiva || !academia) {
      const ultimaConta = (await db.config.get("academia_principal")) || (await db.contas_locais.toCollection().first());
      mostrarTela("tela-cadastro-academia");
      alternarAbaAuth("login");
      const inputLogin = document.getElementById("login-identificador");
      if (inputLogin && ultimaConta?.telefone && !inputLogin.value) {
        inputLogin.value = ultimaConta.telefone;
      }
      return;
    }

    academia = await guardarContaAtiva(academia);
    await limparDadosLocaisDeOutraConta(academia.gymId);

    if (navigator.onLine && supabaseClient) {
      academia = await sincronizarLicencaNuvem(academia);
      await puxarDadosContaDaNuvem(academia.gymId);
    }

    const agora = Date.now();
    if (academia.ultimoAcesso && agora < academia.ultimoAcesso) {
      alert("Erro de data/hora detetado no dispositivo! Por favor, acerta o relógio do aparelho.");
      mostrarBloqueio(academia);
      return;
    }

    academia = await guardarContaAtiva({ ...academia, ultimoAcesso: agora });

    const msPorDia = 1000 * 60 * 60 * 24;
    const diasRestantes = Math.ceil((academia.licencaExpiraEm - agora) / msPorDia);

    if (diasRestantes <= 0) {
      mostrarBloqueio(academia);
    } else {
      abrirPainelPrincipal(academia, diasRestantes);
    }
  } catch (err) {
    console.error("Erro ao iniciar GymControl:", err);
    mostrarTela("tela-cadastro-academia");
    alternarAbaAuth("login");
  }
}

// 3A. LOGIN
document.getElementById("form-login")?.addEventListener("submit", async (e) => {
  e.preventDefault();

  const identificadorDigitado = normalizarIdentificador(document.getElementById("login-identificador").value);
  const senhaDigitada = document.getElementById("login-senha").value;
  const senhaHashDigitada = await gerarHashSenha(senhaDigitada);

  if (!identificadorDigitado || !senhaDigitada) {
    exibirErroAuth("Preenche o telefone/email e o PIN.");
    return;
  }

  if (supabaseClient && navigator.onLine) {
    try {
      const { data: contaRemota, error } = await comTimeout(
        supabaseClient
          .from("academias")
          .select("*")
          .eq("telefone", identificadorDigitado)
          .maybeSingle(),
        5000
      );

      if (error) {
        console.warn("Erro Supabase login:", error.message);
      } else if (contaRemota) {
        if (contaRemota.senha_hash !== senhaHashDigitada) {
          exibirErroAuth("Palavra-passe ou PIN incorreto.");
          return;
        }

        const contaLocalExistente = await obterContaPorGymId(contaRemota.gym_id);
        const agora = Date.now();

        const registroLocal = await guardarContaAtiva({
          gymId: contaRemota.gym_id,
          nome: contaRemota.nome_academia,
          responsavel: contaRemota.responsavel,
          telefone: normalizarIdentificador(contaRemota.telefone || identificadorDigitado),
          senhaHash: contaRemota.senha_hash,
          criadoEm: contaRemota.criado_em ? new Date(contaRemota.criado_em).getTime() : (contaLocalExistente?.criadoEm || agora),
          ultimoAcesso: agora,
          licencaExpiraEm: contaRemota.licenca_expira_em ? new Date(contaRemota.licenca_expira_em).getTime() : (agora + 30 * 24 * 60 * 60 * 1000),
          chavesUsadas: contaLocalExistente?.chavesUsadas || [],
          precos: contaLocalExistente?.precos || { diario: 100, semanal: 500, mensal: 1500 }
        });

        localStorage.setItem(CHAVE_SESSAO_LOCAL, registroLocal.gymId);
        await limparDadosLocaisDeOutraConta(registroLocal.gymId);
        await puxarDadosContaDaNuvem(registroLocal.gymId);

        document.getElementById("form-login").reset();
        await iniciarApp();
        return;
      }
    } catch {
      // Fallback local abaixo
    }
  }

  const contaLocal = await encontrarContaLocalPorIdentificador(identificadorDigitado);
  if (!contaLocal) {
    exibirErroAuth("Conta não encontrada neste dispositivo ou sem ligação à nuvem para verificar.");
    return;
  }

  if (contaLocal.senhaHash && contaLocal.senhaHash !== senhaHashDigitada) {
    exibirErroAuth("Palavra-passe ou PIN incorreto.");
    return;
  }

  await guardarContaAtiva({ ...contaLocal, ultimoAcesso: Date.now() });
  localStorage.setItem(CHAVE_SESSAO_LOCAL, contaLocal.gymId);
  await limparDadosLocaisDeOutraConta(contaLocal.gymId);
  document.getElementById("form-login").reset();
  await iniciarApp();
});

// 3B. SIGN UP
document.getElementById("form-academia")?.addEventListener("submit", async (e) => {
  e.preventDefault();

  const nome = document.getElementById("gym-nome").value.trim();
  const responsavel = document.getElementById("gym-responsavel").value.trim();
  const telefoneNormalizado = normalizarIdentificador(document.getElementById("gym-telefone").value);
  const senha = document.getElementById("gym-senha").value;
  const senhaHash = await gerarHashSenha(senha);

  if (!nome || !responsavel || !telefoneNormalizado || senha.length < 4) {
    exibirErroAuth("Preenche todos os campos obrigatórios (PIN com mínimo de 4 caracteres).");
    return;
  }

  if (supabaseClient && navigator.onLine) {
    try {
      const { data: contaExistente, error: erroBusca } = await comTimeout(
        supabaseClient
          .from("academias")
          .select("gym_id, telefone")
          .eq("telefone", telefoneNormalizado)
          .maybeSingle(),
        5000
      );

      if (!erroBusca && contaExistente) {
        exibirErroAuth("Este telefone já está registado. Faz login ou usa 'Esqueceu o PIN?'.");
        return;
      }

      const { data: trialExistente, error: erroTrial } = await comTimeout(
        supabaseClient
          .from("historico_trials")
          .select("telefone")
          .eq("telefone", telefoneNormalizado)
          .maybeSingle(),
        5000
      );

      if (!erroTrial && trialExistente) {
        exibirErroAuth(`Este número já utilizou o mês gratuito de teste. Faz login ou envia ${VALOR_RENOVACAO_MT} MT para renovar.`);
        return;
      }

      const idUnico = "GYM-" + Math.floor(1000 + Math.random() * 9000);
      const agora = Date.now();
      const trintaDiasEmMs = 30 * 24 * 60 * 60 * 1000;
      const expiraEmIso = new Date(agora + trintaDiasEmMs).toISOString();

      const { error: erroInsertAcademia } = await supabaseClient
        .from("academias")
        .insert({
          gym_id: idUnico,
          nome_academia: nome,
          responsavel: responsavel,
          telefone: telefoneNormalizado,
          senha_hash: senhaHash,
          licenca_expira_em: expiraEmIso
        });

      if (erroInsertAcademia) {
        exibirErroAuth("Não foi possível criar a conta na nuvem. Verifica se o número já está registado.");
        return;
      }

      await supabaseClient
        .from("historico_trials")
        .insert({
          telefone: telefoneNormalizado,
          gym_id: idUnico
        });

      await guardarContaAtiva({
        gymId: idUnico,
        nome,
        responsavel,
        telefone: telefoneNormalizado,
        senhaHash,
        criadoEm: agora,
        ultimoAcesso: agora,
        licencaExpiraEm: agora + trintaDiasEmMs,
        chavesUsadas: [],
        precos: { diario: 100, semanal: 500, mensal: 1500 }
      });

      localStorage.setItem(CHAVE_SESSAO_LOCAL, idUnico);
      await limparDadosLocaisDeOutraConta(idUnico);

      document.getElementById("form-academia").reset();
      await iniciarApp();
      return;
    } catch {
      // Fallback local abaixo
    }
  }

  const existenteLocal = await encontrarContaLocalPorIdentificador(telefoneNormalizado);
  if (existenteLocal) {
    exibirErroAuth("Este telefone já existe neste dispositivo. Faz login com o teu PIN.");
    alternarAbaAuth("login");
    return;
  }

  const idUnico = "GYM-" + Math.floor(1000 + Math.random() * 9000);
  const agora = Date.now();
  const trintaDiasEmMs = 30 * 24 * 60 * 60 * 1000;

  await guardarContaAtiva({
    gymId: idUnico,
    nome,
    responsavel,
    telefone: telefoneNormalizado,
    senhaHash,
    criadoEm: agora,
    ultimoAcesso: agora,
    licencaExpiraEm: agora + trintaDiasEmMs,
    chavesUsadas: [],
    precos: { diario: 100, semanal: 500, mensal: 1500 }
  });

  localStorage.setItem(CHAVE_SESSAO_LOCAL, idUnico);
  await limparDadosLocaisDeOutraConta(idUnico);

  document.getElementById("form-academia").reset();
  await iniciarApp();
});

// 3C. RECUPERAÇÃO / REDEFINIÇÃO DE PIN POR TELEFONE + NOME DA ACADEMIA
document.getElementById("form-recuperar-pin")?.addEventListener("submit", async (e) => {
  e.preventDefault();

  const telefoneNormalizado = normalizarIdentificador(document.getElementById("rec-telefone").value);
  const nomeAcademia = document.getElementById("rec-nome-academia").value.trim();
  const novoPin = document.getElementById("rec-novo-pin").value.trim();
  const btnSubmit = document.getElementById("btn-submit-recuperar");

  if (!telefoneNormalizado || !nomeAcademia || novoPin.length < 4) {
    exibirErroAuth("Preenche todos os campos corretamente (PIN com mínimo de 4 caracteres).");
    return;
  }

  const novoHash = await gerarHashSenha(novoPin);
  if (btnSubmit) {
    btnSubmit.disabled = true;
    btnSubmit.textContent = "A verificar dados...";
  }

  try {
    if (supabaseClient && navigator.onLine) {
      let recuperadoRemoto = false;
      let gymIdRecuperado = null;
      let nomeRecuperado = nomeAcademia;

      const { data: rpcData, error: rpcError } = await comTimeout(
        supabaseClient.rpc("recuperar_redefinir_pin_academia", {
          p_telefone: telefoneNormalizado,
          p_nome_academia: nomeAcademia,
          p_novo_pin: novoPin
        }),
        5000
      );

      if (!rpcError && rpcData) {
        const resultado = Array.isArray(rpcData) ? rpcData[0] : rpcData;
        if (resultado && resultado.sucesso === false) {
          exibirErroAuth(resultado.mensagem || "Telefone ou nome da academia não conferem.");
          return;
        }
        if (resultado && resultado.sucesso) {
          recuperadoRemoto = true;
          gymIdRecuperado = resultado.gym_id || null;
          nomeRecuperado = resultado.nome_academia || nomeAcademia;
        }
      }

      if (!recuperadoRemoto) {
        const { data: contaRemota, error: errSelect } = await comTimeout(
          supabaseClient
            .from("academias")
            .select("*")
            .eq("telefone", telefoneNormalizado)
            .maybeSingle(),
          5000
        );

        if (errSelect || !contaRemota) {
          exibirErroAuth("Telefone ou nome da academia não conferem.");
          return;
        }

        if (normalizarNomeComparacao(contaRemota.nome_academia) !== normalizarNomeComparacao(nomeAcademia)) {
          exibirErroAuth("O nome da academia não corresponde ao registo deste telefone.");
          return;
        }

        const { error: errUpdate } = await comTimeout(
          supabaseClient
            .from("academias")
            .update({ senha_hash: novoHash })
            .eq("gym_id", contaRemota.gym_id),
          5000
        );

        if (errUpdate) {
          exibirErroAuth("Não foi possível atualizar o PIN na nuvem. Verifica as permissões da tabela.");
          return;
        }

        recuperadoRemoto = true;
        gymIdRecuperado = contaRemota.gym_id;
        nomeRecuperado = contaRemota.nome_academia;
      }

      const contaLocalExistente = gymIdRecuperado
        ? await obterContaPorGymId(gymIdRecuperado)
        : await encontrarContaLocalPorIdentificador(telefoneNormalizado);

      if (contaLocalExistente || gymIdRecuperado) {
        await guardarContaAtiva({
          ...(contaLocalExistente || {}),
          gymId: gymIdRecuperado || contaLocalExistente.gymId,
          nome: nomeRecuperado,
          responsavel: contaLocalExistente?.responsavel || nomeRecuperado,
          telefone: telefoneNormalizado,
          senhaHash: novoHash,
          criadoEm: contaLocalExistente?.criadoEm || Date.now(),
          ultimoAcesso: Date.now(),
          licencaExpiraEm: contaLocalExistente?.licencaExpiraEm || (Date.now() + 30 * 24 * 60 * 60 * 1000)
        });
      }

      document.getElementById("form-recuperar-pin").reset();
      alternarAbaAuth("login");

      const inputLoginId = document.getElementById("login-identificador");
      if (inputLoginId) inputLoginId.value = telefoneNormalizado;

      exibirErroAuth("PIN redefinido com sucesso! Já podes entrar com o novo PIN.", true);
      return;
    }

    const contaLocal = await encontrarContaLocalPorIdentificador(telefoneNormalizado);
    if (!contaLocal) {
      exibirErroAuth("Sem internet e conta não encontrada localmente. Liga-te à rede para recuperar.");
      return;
    }

    const telBate = normalizarIdentificador(contaLocal.telefone) === telefoneNormalizado;
    const nomeBate = normalizarNomeComparacao(contaLocal.nome) === normalizarNomeComparacao(nomeAcademia);

    if (!telBate || !nomeBate) {
      exibirErroAuth("Telefone ou nome da academia não correspondem à conta local.");
      return;
    }

    await guardarContaAtiva({ ...contaLocal, senhaHash: novoHash });

    document.getElementById("form-recuperar-pin").reset();
    alternarAbaAuth("login");

    const inputLoginId = document.getElementById("login-identificador");
    if (inputLoginId) inputLoginId.value = telefoneNormalizado;

    exibirErroAuth("PIN local atualizado! Quando estiveres online, entra para sincronizar com a nuvem.", true);
  } finally {
    if (btnSubmit) {
      btnSubmit.disabled = false;
      btnSubmit.textContent = "Redefinir PIN & Entrar";
    }
  }
});

function terminarSessao() {
  localStorage.removeItem(CHAVE_SESSAO_LOCAL);
  window.pagamentosCache = [];
  window.checkinsCache = [];
  toggleMenuLateral(false);
  iniciarApp();
}

// 4. PREÇOS DA ACADEMIA (COM LOCK ANTI-DUPLO)
async function salvarPrecosPlanos(e) {
  e.preventDefault();
  if (aGuardarPrecos) return;
  aGuardarPrecos = true;

  const btn = document.getElementById("btn-guardar-precos");
  const textoAntigo = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "A guardar...";
  }

  try {
    const diario = parseFloat(document.getElementById("preco-diario").value);
    const semanal = parseFloat(document.getElementById("preco-semanal").value);
    const mensal = parseFloat(document.getElementById("preco-mensal").value);

    const gymId = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId;
    const academiaAtual = await obterContaPorGymId(gymId);
    const academia = await guardarContaAtiva({
      ...(academiaAtual || {}),
      precos: { diario, semanal, mensal }
    });

    atualizarInterfacePrecos(academia);
    alert("Preços atualizados com sucesso!");
  } finally {
    aGuardarPrecos = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = textoAntigo;
    }
  }
}

document.getElementById("form-precos-planos")?.addEventListener("submit", salvarPrecosPlanos);
document.getElementById("form-precos")?.addEventListener("submit", salvarPrecosPlanos);

function atualizarInterfacePrecos(academia) {
  const precos = academia.precos || { diario: 100, semanal: 500, mensal: 1500 };
  const elDiario = document.getElementById("preco-diario");
  const elSemanal = document.getElementById("preco-semanal");
  const elMensal = document.getElementById("preco-mensal");
  if (elDiario) elDiario.value = precos.diario;
  if (elSemanal) elSemanal.value = precos.semanal;
  if (elMensal) elMensal.value = precos.mensal;

  const selectPlano = document.getElementById("aluno-plano");
  if (selectPlano) {
    selectPlano.innerHTML = `
      <option value="diario">Diário (1 Dia) - ${precos.diario.toLocaleString("pt-MZ")} MT</option>
      <option value="semanal">Semanal (7 Dias) - ${precos.semanal.toLocaleString("pt-MZ")} MT</option>
      <option value="mensal" selected>Mensal (30 Dias) - ${precos.mensal.toLocaleString("pt-MZ")} MT</option>
    `;
  }
}

// 5. ATIVAÇÃO DE LICENÇA VIA CHAVE SHA-256 (+30 DIAS)
document.getElementById("form-ativar-licenca")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const codigoInput = document.getElementById("input-chave-licenca").value.trim().toUpperCase();
  const gymId = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId;
  const academia = await obterContaPorGymId(gymId);
  if (!academia) return;

  if (!codigoInput || !codigoInput.includes("-")) {
    exibirErroChave("Introduz uma chave válida no formato LOTE-CÓDIGO (ex: MES01-A1B2C3).");
    return;
  }

  const chaveOfflineValida = await verificarChaveOffline(academia.gymId, codigoInput);
  if (!chaveOfflineValida) {
    exibirErroChave("Chave inválida para este ID de ginásio. Confere o ID e tenta novamente.");
    return;
  }

  if (academia.chavesUsadas && academia.chavesUsadas.includes(codigoInput)) {
    exibirErroChave("Esta chave já foi utilizada anteriormente.");
    return;
  }

  const agora = Date.now();
  const mais30Dias = 30 * 24 * 60 * 60 * 1000;
  const novasChaves = [...(academia.chavesUsadas || []), codigoInput];

  await guardarContaAtiva({
    ...academia,
    licencaExpiraEm: agora + mais30Dias,
    ultimoAcesso: agora,
    chavesUsadas: novasChaves
  });

  if (supabaseClient && navigator.onLine) {
    try {
      await comTimeout(
        supabaseClient
          .from("academias")
          .update({ licenca_expira_em: new Date(agora + mais30Dias).toISOString() })
          .eq("gym_id", academia.gymId),
        4000
      );
    } catch {}
  }

  document.getElementById("form-ativar-licenca").reset();
  alert("Licença renovada com sucesso por mais 30 dias!");
  iniciarApp();
});

// 6. NOVO ALUNO & CAIXA (Grava local instantaneamente + lock anti-duplo + sync não bloqueante)
document.getElementById("form-novo-aluno")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (aGuardarAluno) return;
  aGuardarAluno = true;

  const btnSalvar = document.getElementById("btn-salvar-aluno");
  const textoBtnAntigo = btnSalvar ? btnSalvar.textContent : "";
  if (btnSalvar) {
    btnSalvar.disabled = true;
    btnSalvar.textContent = "A guardar...";
  }

  try {
    const nome = document.getElementById("aluno-nome").value.trim();
    const telefone = document.getElementById("aluno-telefone").value.trim();
    const plano = document.getElementById("aluno-plano").value;
    const metodoPagamento = document.getElementById("pagamento-metodo").value;

    if (!nome || !telefone) {
      alert("Preenche o nome e o telefone do aluno.");
      return;
    }

    const gymIdSessao = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";
    const academia = await obterContaPorGymId(gymIdSessao);
    const gymId = academia?.gymId || gymIdSessao;
    const precos = academia?.precos || { diario: 100, semanal: 500, mensal: 1500 };

    let valorPago = precos.mensal;
    let diasAdicionais = 30;
    if (plano === "diario") { valorPago = precos.diario; diasAdicionais = 1; }
    else if (plano === "semanal") { valorPago = precos.semanal; diasAdicionais = 7; }

    const agora = Date.now();
    const msPorDia = 24 * 60 * 60 * 1000;
    const dataExpiracao = agora + (diasAdicionais * msPorDia);
    const alunoUid = gerarUidUnico("aluno");
    const pagamentoUid = gerarUidUnico("pag");

    const alunoId = await db.alunos.add({
      uid: alunoUid,
      gymId,
      nome,
      telefone,
      plano,
      dataCadastro: agora,
      dataExpiracao,
      sincronizado: 0
    });

    const pagamentoId = await db.pagamentos.add({
      uid: pagamentoUid,
      gymId,
      alunoUid,
      alunoId,
      alunoNome: nome,
      plano,
      valor: valorPago,
      metodo: metodoPagamento,
      dataHora: agora,
      sincronizado: 0
    });

    const alunoSalvo = await db.alunos.get(alunoId);
    const pagamentoSalvo = await db.pagamentos.get(pagamentoId);

    if (navigator.onLine && supabaseClient) {
      Promise.allSettled([
        enviarAlunoParaNuvem(alunoSalvo),
        enviarPagamentoParaNuvem(pagamentoSalvo, alunoUid)
      ]).catch(() => {});
    }

    document.getElementById("form-novo-aluno").reset();
    alternarFormAluno(false);
    await atualizarTudo();

    if (typeof abrirCartaoQRAluno === "function" && alunoSalvo) {
      await abrirCartaoQRAluno(alunoSalvo);
    } else {
      alert(`Aluno ${nome} cadastrado com sucesso! Pagamento de ${valorPago.toLocaleString("pt-MZ")} MT registado.`);
    }
  } catch (err) {
    console.error("Erro ao cadastrar aluno:", err);
    alert("Ocorreu um erro ao guardar o cadastro do aluno.");
  } finally {
    aGuardarAluno = false;
    if (btnSalvar) {
      btnSalvar.disabled = false;
      btnSalvar.textContent = textoBtnAntigo || "Salvar & Pagar";
    }
  }
});

// 7. CARREGAMENTO DE ESTATÍSTICAS, CAIXA E ALUNOS
async function atualizarTudo() {
  await carregarAlunosEstatisticasCaixa();
  await carregarCheckinsHoje();
  await carregarRelatoriosFinanceiros();
  await carregarHistoricoTreinos();
}

async function carregarAlunosEstatisticasCaixa() {
  const gymIdSessao = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";
  const todosAlunos = await db.alunos.toArray();
  const todosPagamentos = await db.pagamentos.toArray();

  const alunos = gymIdSessao
    ? todosAlunos.filter(a => a.gymId === gymIdSessao)
    : [];
  const pagamentos = gymIdSessao
    ? todosPagamentos.filter(p => p.gymId === gymIdSessao)
    : [];

  const corpoTabela = document.getElementById("tabela-alunos-corpo");
  if (!corpoTabela) return;

  corpoTabela.innerHTML = "";

  let totalExpiramEmBreve = 0;
  let totalCaixaHoje = 0;
  const totaisPorMetodo = { "Dinheiro": 0, "M-Pesa": 0, "e-Mola": 0, "POS": 0 };

  const agora = Date.now();
  const tresDiasEmMs = 3 * 24 * 60 * 60 * 1000;
  const hojeInicio = new Date().setHours(0, 0, 0, 0);

  const corpoPagamentos = document.getElementById("tabela-pagamentos-corpo");
  if (corpoPagamentos) corpoPagamentos.innerHTML = "";

  const pagamentosHoje = pagamentos
    .filter(p => p.dataHora >= hojeInicio)
    .sort((a, b) => b.dataHora - a.dataHora);

  pagamentosHoje.forEach(pag => {
    totalCaixaHoje += Number(pag.valor || 0);
    if (totaisPorMetodo[pag.metodo] !== undefined) totaisPorMetodo[pag.metodo] += Number(pag.valor || 0);

    if (corpoPagamentos) {
      const horaFormatada = new Date(pag.dataHora).toLocaleTimeString("pt-MZ", { hour: "2-digit", minute: "2-digit" });
      const trPag = document.createElement("tr");
      trPag.innerHTML = `
        <td class="p-3 text-slate-400 font-mono text-xs">${horaFormatada}</td>
        <td class="p-3 font-medium text-white">${pag.alunoNome || "Aluno"}</td>
        <td class="p-3 capitalize text-slate-300">${pag.plano}</td>
        <td class="p-3 text-slate-300">${pag.metodo}</td>
        <td class="p-3 text-right font-semibold text-teal-400">${Number(pag.valor || 0).toLocaleString("pt-MZ")} MT</td>
      `;
      corpoPagamentos.appendChild(trPag);
    }
  });

  if (corpoPagamentos && pagamentosHoje.length === 0) {
    corpoPagamentos.innerHTML = `<tr><td colspan="5" class="p-4 text-center text-slate-500">Nenhuma entrada registada hoje.</td></tr>`;
  }

  const boxResumoMetodos = document.getElementById("resumo-metodos-hoje");
  if (boxResumoMetodos) {
    boxResumoMetodos.innerHTML = Object.entries(totaisPorMetodo)
      .filter(([_, valor]) => valor > 0)
      .map(([metodo, valor]) => `<span class="bg-[#04090e] border border-slate-800 px-2.5 py-1 rounded-lg text-slate-300">${metodo}: <strong class="text-teal-400">${valor.toLocaleString("pt-MZ")} MT</strong></span>`)
      .join("");
  }

  const elemCaixa = document.getElementById("stat-caixa-hoje");
  if (elemCaixa) {
    elemCaixa.textContent = typeof formatarMoedaMZ === "function"
      ? formatarMoedaMZ(totalCaixaHoje)
      : `${totalCaixaHoje.toLocaleString("pt-MZ")} MT`;
  }

  if (alunos.length === 0) {
    corpoTabela.innerHTML = `<tr><td colspan="6" class="p-4 text-center text-slate-500">Nenhum aluno cadastrado ainda. Clica no botão + para registar.</td></tr>`;
    document.getElementById("stat-total-alunos").textContent = "0";
    document.getElementById("stat-expiram-breve").textContent = "0";
    return;
  }

  document.getElementById("stat-total-alunos").textContent = alunos.length;

  alunos.forEach(aluno => {
    const expirado = aluno.dataExpiracao < agora;
    const prestesAExpirar = !expirado && (aluno.dataExpiracao <= (agora + tresDiasEmMs));
    if (prestesAExpirar) totalExpiramEmBreve++;

    if (filtroAtualAlunos === "ativos" && (expirado || prestesAExpirar)) return;
    if (filtroAtualAlunos === "breve" && !prestesAExpirar) return;
    if (filtroAtualAlunos === "expirados" && !expirado) return;

    const dataFormatada = new Date(aluno.dataExpiracao).toLocaleDateString("pt-MZ");
    const badgeStatus = expirado
      ? `<span class="bg-rose-500/20 text-rose-400 text-xs px-2.5 py-1 rounded-full border border-rose-500/30 font-semibold">Expirado</span>`
      : prestesAExpirar
      ? `<span class="bg-amber-500/20 text-amber-300 text-xs px-2.5 py-1 rounded-full border border-amber-500/30 font-semibold">Expira em breve</span>`
      : `<span class="bg-teal-500/20 text-teal-300 text-xs px-2.5 py-1 rounded-full border border-teal-500/30">Ativo</span>`;

    const linha = document.createElement("tr");
    linha.innerHTML = `
      <td class="p-3 font-medium text-white">${aluno.nome}</td>
      <td class="p-3 text-slate-300">${aluno.telefone}</td>
      <td class="p-3 capitalize text-slate-300">${aluno.plano}</td>
      <td class="p-3 text-slate-300">${dataFormatada}</td>
      <td class="p-3">${badgeStatus}</td>
      <td class="p-3 text-right">
        <div class="inline-flex items-center justify-end gap-1.5">
          <button type="button" onclick="abrirCartaoQRAlunoPorId(${aluno.id})"
                  class="bg-teal-500/15 hover:bg-teal-400 hover:text-slate-950 text-teal-300 border border-teal-500/30 text-xs font-bold px-2.5 py-1.5 rounded-xl transition"
                  title="Ver e partilhar QR Code de acesso">
            QR Code
          </button>
          <button type="button" onclick="abrirModalRenovacao(${aluno.id}, '${aluno.nome.replace(/'/g, "\\'")}')"
                  class="bg-[#12222f] hover:bg-teal-400 hover:text-slate-950 text-slate-200 text-xs font-semibold px-3 py-1.5 rounded-xl transition">
            Renovar
          </button>
        </div>
      </td>
    `;
    corpoTabela.appendChild(linha);
  });

  const elemExpiramBreve = document.getElementById("stat-expiram-breve");
  if (elemExpiramBreve) elemExpiramBreve.textContent = totalExpiramEmBreve;
}

function filtrarAlunos(tipo) {
  filtroAtualAlunos = tipo;
  ["todos", "ativos", "breve", "expirados"].forEach(t => {
    const btn = document.getElementById(`filtro-${t}`);
    if (btn) {
      btn.className = t === tipo
        ? "px-3.5 py-1.5 rounded-full bg-teal-400 text-slate-950 font-extrabold transition"
        : "px-3.5 py-1.5 rounded-full bg-[#04090e] border border-slate-800 text-slate-300 hover:bg-[#12222f] transition";
    }
  });
  carregarAlunosEstatisticasCaixa();
}

// 8. MODAL DE RENOVAÇÃO DE PLANO DO ALUNO (COM LOCK ANTI-DUPLO)
async function abrirModalRenovacao(alunoId, nomeAluno) {
  const gymIdSessao = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";
  const academia = await obterContaPorGymId(gymIdSessao);
  const precos = academia?.precos || { diario: 100, semanal: 500, mensal: 1500 };

  const elId = document.getElementById("renovacao-aluno-id") || document.getElementById("modal-aluno-id");
  const elNome = document.getElementById("modal-renovacao-aluno-nome") || document.getElementById("modal-aluno-nome");
  const elPlano = document.getElementById("renovacao-plano") || document.getElementById("modal-plano-select");

  if (elId) elId.value = alunoId;
  if (elNome) elNome.textContent = `Aluno: ${nomeAluno}`;
  if (elPlano) {
    elPlano.innerHTML = `
      <option value="diario">Diário (+1 Dia) - ${precos.diario.toLocaleString("pt-MZ")} MT</option>
      <option value="semanal">Semanal (+7 Dias) - ${precos.semanal.toLocaleString("pt-MZ")} MT</option>
      <option value="mensal" selected>Mensal (+30 Dias) - ${precos.mensal.toLocaleString("pt-MZ")} MT</option>
    `;
  }
  document.getElementById("modal-renovacao")?.classList.remove("hidden");
}

function fecharModalRenovacao() {
  document.getElementById("modal-renovacao")?.classList.add("hidden");
}

document.getElementById("form-renovar-aluno")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (aRenovarAluno) return;
  aRenovarAluno = true;

  const btnRenovar = document.getElementById("btn-confirmar-renovacao");
  const textoAntigo = btnRenovar ? btnRenovar.textContent : "";
  if (btnRenovar) {
    btnRenovar.disabled = true;
    btnRenovar.textContent = "A confirmar...";
  }

  try {
    const elId = document.getElementById("renovacao-aluno-id") || document.getElementById("modal-aluno-id");
    const elPlano = document.getElementById("renovacao-plano") || document.getElementById("modal-plano-select");
    const elMetodo = document.getElementById("renovacao-metodo") || document.getElementById("modal-metodo-select");

    const alunoId = parseInt(elId?.value, 10);
    const plano = elPlano?.value || "mensal";
    const metodo = elMetodo?.value || "Dinheiro";

    const aluno = await db.alunos.get(alunoId);
    if (!aluno) return;

    const gymIdSessao = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";
    const academia = await obterContaPorGymId(aluno.gymId || gymIdSessao);
    const gymId = aluno.gymId || academia?.gymId || "";
    const precos = academia?.precos || { diario: 100, semanal: 500, mensal: 1500 };

    let valorPago = precos.mensal;
    let diasAdicionais = 30;
    if (plano === "diario") { valorPago = precos.diario; diasAdicionais = 1; }
    if (plano === "semanal") { valorPago = precos.semanal; diasAdicionais = 7; }

    const agora = Date.now();
    const msPorDia = 24 * 60 * 60 * 1000;
    const baseCalculo = aluno.dataExpiracao > agora ? aluno.dataExpiracao : agora;
    const novaExpiracao = baseCalculo + (diasAdicionais * msPorDia);
    const alunoUid = aluno.uid || gerarUidUnico("aluno");
    const pagamentoUid = gerarUidUnico("pag");

    await db.alunos.update(alunoId, {
      uid: alunoUid,
      gymId,
      plano,
      dataExpiracao: novaExpiracao,
      sincronizado: 0
    });

    const pagamentoId = await db.pagamentos.add({
      uid: pagamentoUid,
      gymId,
      alunoUid,
      alunoId,
      alunoNome: aluno.nome,
      plano,
      valor: valorPago,
      metodo,
      dataHora: agora,
      sincronizado: 0
    });

    const alunoAtualizado = await db.alunos.get(alunoId);
    const pagamentoSalvo = await db.pagamentos.get(pagamentoId);

    if (navigator.onLine && supabaseClient) {
      Promise.allSettled([
        enviarAlunoParaNuvem(alunoAtualizado),
        enviarPagamentoParaNuvem(pagamentoSalvo, alunoUid)
      ]).catch(() => {});
    }

    fecharModalRenovacao();
    await atualizarTudo();
    alert(`Plano renovado com sucesso para ${aluno.nome}! (+${valorPago.toLocaleString("pt-MZ")} MT no caixa)`);
  } finally {
    aRenovarAluno = false;
    if (btnRenovar) {
      btnRenovar.disabled = false;
      btnRenovar.textContent = textoAntigo || "Confirmar";
    }
  }
});

// 9. VALIDAÇÃO DE CHAVE OFFLINE
async function verificarChaveOffline(gymId, chave) {
  const partes = chave.split("-");
  if (partes.length !== 2) return false;
  const [lote, assinaturaRecebida] = partes;
  const textoParaAssinar = `${gymId}|${lote}|${SEGREDO_MESTRE}`;
  const encoder = new TextEncoder();
  const data = encoder.encode(textoParaAssinar);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashHex = Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return assinaturaRecebida === hashHex.substring(0, 6);
}

// 10. TELAS E BLOQUEIO
function mostrarTela(idTela) {
  ["tela-cadastro-academia", "tela-bloqueio", "painel-principal"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.add("hidden");
  });
  const alvo = document.getElementById(idTela);
  if (alvo) alvo.classList.remove("hidden");
}

function mostrarBloqueio(academia) {
  const elGymId = document.getElementById("bloqueio-gym-id");
  if (elGymId) elGymId.textContent = academia.gymId;
  mostrarTela("tela-bloqueio");
}

function abrirPainelPrincipal(academia, diasRestantes) {
  document.getElementById("header-gym-nome").textContent = academia.nome;
  document.getElementById("header-gym-id").textContent = academia.gymId;

  const badge = document.getElementById("badge-dias-restantes");
  badge.textContent = `${diasRestantes} ${diasRestantes === 1 ? "dia restante" : "dias restantes"}`;
  badge.className = diasRestantes <= 5
    ? "bg-amber-500/15 text-amber-300 text-[11px] font-bold px-2.5 py-1 rounded-full border border-amber-500/30"
    : "bg-teal-500/15 text-teal-300 text-[11px] font-bold px-2.5 py-1 rounded-full border border-teal-500/30";

  mostrarTela("painel-principal");
  atualizarInterfacePrecos(academia);
  atualizarTudo();
}

function exibirErroChave(msg) {
  const el = document.getElementById("msg-erro-chave");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("hidden");
}

async function simularExpiracao() {
  const gymId = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId;
  const academia = await obterContaPorGymId(gymId);
  if (!academia) return;

  const ontem = Date.now() - (24 * 60 * 60 * 1000);
  await guardarContaAtiva({ ...academia, licencaExpiraEm: ontem });

  if (supabaseClient && navigator.onLine) {
    try {
      await comTimeout(
        supabaseClient
          .from("academias")
          .update({ licenca_expira_em: new Date(ontem).toISOString() })
          .eq("gym_id", academia.gymId),
        4000
      );
    } catch {}
  }

  toggleMenuLateral(false);
  mostrarBloqueio(academia);
}

// 11. CHECK-IN RÁPIDO
const inputPesquisa = document.getElementById("input-pesquisa-checkin");
const boxResultados = document.getElementById("resultados-checkin");

if (inputPesquisa) {
  inputPesquisa.addEventListener("input", async (e) => {
    const termo = e.target.value.trim().toLowerCase();
    if (!termo.length) {
      boxResultados?.classList.add("hidden");
      if (boxResultados) boxResultados.innerHTML = "";
      return;
    }

    const gymIdAtual = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";
    const todosAlunos = await db.alunos.toArray();
    const alunos = gymIdAtual
      ? todosAlunos.filter(a => a.gymId === gymIdAtual)
      : [];

    const filtrados = alunos.filter(a => a.nome.toLowerCase().includes(termo));
    if (!boxResultados) return;
    boxResultados.innerHTML = "";

    if (!filtrados.length) {
      boxResultados.innerHTML = `<div class="p-3 text-sm text-slate-400 text-center">Nenhum aluno encontrado.</div>`;
      boxResultados.classList.remove("hidden");
      return;
    }

    filtrados.forEach(aluno => {
      const expirado = aluno.dataExpiracao < Date.now();
      const dataFormatada = new Date(aluno.dataExpiracao).toLocaleDateString("pt-MZ");
      const statusTexto = expirado ? "EXPIRADO" : "ATIVO";
      const corStatus = expirado ? "text-rose-400 bg-rose-500/10" : "text-teal-400 bg-teal-500/10";

      const item = document.createElement("div");
      item.className = "p-3 hover:bg-[#12222f] flex justify-between items-center cursor-pointer transition gap-2";
      item.innerHTML = `
        <div>
          <p class="font-medium text-white text-sm">${aluno.nome}</p>
          <p class="text-xs text-slate-400">Tel: ${aluno.telefone} • Expira: ${dataFormatada}</p>
        </div>
        <div class="flex items-center gap-3 shrink-0">
          <span class="text-xs px-2.5 py-1 rounded font-semibold ${corStatus}">${statusTexto}</span>
          <button type="button" onclick="realizarCheckin(${aluno.id}, '${aluno.nome.replace(/'/g, "\\'")}', ${expirado})"
                  class="bg-teal-400 hover:bg-teal-300 text-slate-950 font-bold px-3 py-1.5 rounded-xl text-xs transition">
            Fazer Check-in
          </button>
        </div>
      `;
      boxResultados.appendChild(item);
    });

    boxResultados.classList.remove("hidden");
  });
}

async function realizarCheckin(alunoId, nomeAluno, expirado) {
  const aluno = await db.alunos.get(alunoId);

  if (expirado) {
    if (typeof window.mostrarFeedbackCheckin === "function") {
      window.mostrarFeedbackCheckin(
        "erro",
        `Entrada bloqueada: a mensalidade de ${nomeAluno} está EXPIRADA.`,
        aluno || { id: alunoId, nome: nomeAluno }
      );
    } else {
      alert(`ATENÇÃO: A mensalidade de ${nomeAluno} está EXPIRADA!`);
    }
    return;
  }

  const gymIdSessao = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";
  const gymId = aluno?.gymId || gymIdSessao;
  const alunoUid = aluno?.uid || null;
  const agora = Date.now();
  const hojeInicio = new Date().setHours(0, 0, 0, 0);

  const todosCheckins = await db.checkins.toArray();
  const entradasHojeAluno = todosCheckins.filter(c =>
    c.gymId === gymId &&
    c.dataHora >= hojeInicio &&
    (c.alunoId === alunoId || (alunoUid && c.alunoUid === alunoUid))
  ).sort((a, b) => b.dataHora - a.dataHora);

  if (entradasHojeAluno.length > 0) {
    const ultimaHora = new Date(entradasHojeAluno[0].dataHora).toLocaleTimeString("pt-MZ", { hour: "2-digit", minute: "2-digit" });
    if (typeof window.mostrarFeedbackCheckin === "function") {
      window.mostrarFeedbackCheckin(
        "aviso",
        `Limite diário atingido: ${nomeAluno} já realizou o seu 1 check-in diário hoje às ${ultimaHora}.`
      );
    } else {
      alert(`Limite diário atingido: ${nomeAluno} já realizou o seu 1 check-in diário hoje às ${ultimaHora}.`);
    }
    return;
  }

  const checkinUid = gerarUidUnico("chk");

  const checkinId = await db.checkins.add({
    uid: checkinUid,
    gymId,
    alunoUid,
    alunoId,
    alunoNome: nomeAluno,
    plano: aluno?.plano || null,
    dataHora: agora,
    sincronizado: 0
  });

  const checkinSalvo = await db.checkins.get(checkinId);
  if (navigator.onLine && supabaseClient) {
    enviarCheckinParaNuvem(checkinSalvo, alunoUid).catch(() => {});
  }

  if (inputPesquisa) inputPesquisa.value = "";
  if (boxResultados) boxResultados.classList.add("hidden");

  if (typeof window.mostrarFeedbackCheckin === "function") {
    const validadeTxt = aluno?.dataExpiracao
      ? ` • Válido até ${new Date(aluno.dataExpiracao).toLocaleDateString("pt-MZ")}`
      : "";
    window.mostrarFeedbackCheckin(
      "sucesso",
      `Entrada confirmada: ${nomeAluno}${validadeTxt}`
    );
  } else {
    alert(`Check-in registado com sucesso para ${nomeAluno}!`);
  }

  await carregarCheckinsHoje();
  await carregarHistoricoTreinos();
}

async function carregarCheckinsHoje() {
  const gymIdAtual = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";
  const todosCheckins = await db.checkins.toArray();
  const checkins = gymIdAtual
    ? todosCheckins.filter(c => c.gymId === gymIdAtual)
    : [];

  const corpoCheckins = document.getElementById("tabela-checkins-hoje");
  if (!corpoCheckins) return;
  corpoCheckins.innerHTML = "";

  const hojeInicio = new Date().setHours(0, 0, 0, 0);
  const checkinsHoje = checkins.filter(c => c.dataHora >= hojeInicio).sort((a, b) => b.dataHora - a.dataHora);

  if (!checkinsHoje.length) {
    corpoCheckins.innerHTML = `<tr><td colspan="3" class="p-4 text-center text-slate-500">Nenhum check-in registado hoje.</td></tr>`;
    return;
  }

  checkinsHoje.forEach(chk => {
    const horaFormatada = new Date(chk.dataHora).toLocaleTimeString("pt-MZ", { hour: "2-digit", minute: "2-digit" });
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td class="p-3 text-slate-400 font-mono text-xs">${horaFormatada}</td>
      <td class="p-3 font-medium text-white">${chk.alunoNome || "Aluno"}</td>
      <td class="p-3 text-right"><span class="bg-teal-500/20 text-teal-300 text-xs px-2.5 py-1 rounded-full border border-teal-500/30">Entrada Autorizada</span></td>
    `;
    corpoCheckins.appendChild(tr);
  });
}

document.addEventListener("click", (e) => {
  if (inputPesquisa && boxResultados && !inputPesquisa.contains(e.target) && !boxResultados.contains(e.target)) {
    boxResultados.classList.add("hidden");
  }
});

// 12. BACKUP E RESTAURO JSON
async function exportarBackup() {
  try {
    const gymIdAtual = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";
    const academia = await obterContaPorGymId(gymIdAtual);
    const backupCompleto = {
      versao: "3.0",
      dataExportacao: new Date().toISOString(),
      config: academia ? [academia] : [],
      alunos: await db.alunos.filter(a => a.gymId === gymIdAtual).toArray(),
      pagamentos: await db.pagamentos.filter(p => p.gymId === gymIdAtual).toArray(),
      checkins: await db.checkins.filter(c => c.gymId === gymIdAtual).toArray()
    };
    const blob = new Blob([JSON.stringify(backupCompleto, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `backup-gymcontrol-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    alert("Cópia de segurança (Backup) descarregada com sucesso!");
  } catch (err) {
    console.error(err);
    alert("Erro ao gerar o ficheiro de backup.");
  }
}

async function importarBackup(event) {
  const ficheiro = event.target.files?.[0];
  if (!ficheiro) return;

  try {
    const texto = await ficheiro.text();
    const dados = JSON.parse(texto);
    const gymIdAtual = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || dados.config?.[0]?.gymId || "";

    if (Array.isArray(dados.alunos)) {
      for (const a of dados.alunos) {
        const uid = a.uid || gerarUidUnico("aluno");
        const registro = {
          uid,
          gymId: gymIdAtual,
          nome: a.nome,
          telefone: a.telefone || "",
          plano: a.plano || "mensal",
          dataCadastro: a.dataCadastro || Date.now(),
          dataExpiracao: a.dataExpiracao || Date.now(),
          sincronizado: 0
        };
        await db.alunos.add(registro);
        await enviarAlunoParaNuvem({ ...registro, uid });
      }
    }

    if (Array.isArray(dados.pagamentos)) {
      for (const p of dados.pagamentos) {
        const uid = p.uid || gerarUidUnico("pag");
        const registro = {
          uid,
          gymId: gymIdAtual,
          alunoUid: p.alunoUid || null,
          alunoId: p.alunoId || null,
          alunoNome: p.alunoNome || "Aluno",
          plano: p.plano || "mensal",
          valor: Number(p.valor || 0),
          metodo: p.metodo || "Dinheiro",
          dataHora: p.dataHora || Date.now(),
          sincronizado: 0
        };
        await db.pagamentos.add(registro);
        await enviarPagamentoParaNuvem(registro);
      }
    }

    if (Array.isArray(dados.checkins)) {
      for (const c of dados.checkins) {
        const uid = c.uid || gerarUidUnico("chk");
        const registro = {
          uid,
          gymId: gymIdAtual,
          alunoUid: c.alunoUid || null,
          alunoId: c.alunoId || null,
          alunoNome: c.alunoNome || "Aluno",
          plano: c.plano || null,
          dataHora: c.dataHora || Date.now(),
          sincronizado: 0
        };
        await db.checkins.add(registro);
        await enviarCheckinParaNuvem(registro);
      }
    }

    event.target.value = "";
    alert("Backup restaurado e sincronizado com sucesso!");
    await iniciarApp();
  } catch (err) {
    console.error("Erro ao importar backup:", err);
    alert("Ficheiro de backup inválido ou corrompido.");
  }
}

// 13. RELATÓRIOS FINANCEIROS & HISTÓRICO DE TREINOS
let periodoHistoricoTreinos = "diario";
let ultimosCheckinsFiltrados = [];

async function carregarRelatoriosFinanceiros() {
  const gymIdAtual = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";
  const todosPagamentos = await db.pagamentos.toArray();

  const pagamentos = gymIdAtual
    ? todosPagamentos.filter(p => p.gymId === gymIdAtual)
    : [];

  const agora = Date.now();
  const seteDiasAtras = agora - (7 * 24 * 60 * 60 * 1000);
  const dataAtual = new Date();
  const inicioMes = new Date(dataAtual.getFullYear(), dataAtual.getMonth(), 1).getTime();

  let totalSemana = 0;
  let totalMes = 0;

  pagamentos.forEach((pag) => {
    const ts = pag.dataHora || 0;
    const valor = Number(pag.valor || 0);
    if (ts >= seteDiasAtras) totalSemana += valor;
    if (ts >= inicioMes) totalMes += valor;
  });

  const elSemana = document.getElementById("relatorio-total-semana");
  const elMes = document.getElementById("relatorio-total-mes");
  if (elSemana) {
    elSemana.textContent = typeof formatarMoedaMZ === "function"
      ? formatarMoedaMZ(totalSemana)
      : `${totalSemana.toLocaleString("pt-MZ")} MT`;
  }
  if (elMes) {
    elMes.textContent = typeof formatarMoedaMZ === "function"
      ? formatarMoedaMZ(totalMes)
      : `${totalMes.toLocaleString("pt-MZ")} MT`;
  }

  const corpoGeral = document.getElementById("tabela-historico-geral");
  if (!corpoGeral) return;
  corpoGeral.innerHTML = "";

  const ordenados = [...pagamentos].sort((a, b) => (b.dataHora || 0) - (a.dataHora || 0));
  if (!ordenados.length) {
    corpoGeral.innerHTML = `<tr><td colspan="5" class="p-4 text-center text-slate-500">Nenhum pagamento registado até ao momento.</td></tr>`;
    return;
  }

  ordenados.forEach((pag) => {
    const dataFmt = pag.dataHora
      ? new Date(pag.dataHora).toLocaleDateString("pt-MZ")
      : "---";
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td class="p-3 text-slate-400 font-mono text-xs">${dataFmt}</td>
      <td class="p-3 font-medium text-white">${pag.alunoNome || "Aluno"}</td>
      <td class="p-3 capitalize text-slate-300">${pag.plano || "mensal"}</td>
      <td class="p-3 text-slate-300">${pag.metodo || "Dinheiro"}</td>
      <td class="p-3 text-right font-semibold text-teal-400">${Number(pag.valor || 0).toLocaleString("pt-MZ")} MT</td>
    `;
    corpoGeral.appendChild(tr);
  });
}

function filtrarHistoricoTreinos(periodo) {
  periodoHistoricoTreinos = periodo || "diario";
  const periodos = ["diario", "semanal", "mensal", "todos"];

  periodos.forEach((p) => {
    const btn = document.getElementById(`filtro-chk-${p}`);
    if (!btn) return;
    btn.className = p === periodoHistoricoTreinos
      ? "px-3.5 py-1.5 rounded-full bg-teal-400 text-slate-950 text-xs font-extrabold transition"
      : "px-3.5 py-1.5 rounded-full bg-[#04090e] border border-slate-800 text-slate-300 text-xs hover:bg-[#12222f] transition";
  });

  carregarHistoricoTreinos();
}

async function carregarHistoricoTreinos() {
  const gymIdAtual = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";

  const [todosCheckins, todosAlunos] = await Promise.all([
    db.checkins.toArray(),
    db.alunos.toArray()
  ]);

  const checkins = gymIdAtual
    ? todosCheckins.filter(c => c.gymId === gymIdAtual)
    : [];

  const alunos = gymIdAtual
    ? todosAlunos.filter(a => a.gymId === gymIdAtual)
    : [];

  const mapaAlunosPorId = new Map(alunos.map(a => [a.id, a]));
  const mapaAlunosPorUid = new Map(alunos.filter(a => a.uid).map(a => [a.uid, a]));

  const agora = Date.now();
  const hojeInicio = new Date().setHours(0, 0, 0, 0);
  const seteDiasAtras = agora - (7 * 24 * 60 * 60 * 1000);
  const dataAtual = new Date();
  const inicioMes = new Date(dataAtual.getFullYear(), dataAtual.getMonth(), 1).getTime();

  let filtrados = checkins.filter((c) => {
    const ts = c.dataHora || 0;
    if (periodoHistoricoTreinos === "diario") return ts >= hojeInicio;
    if (periodoHistoricoTreinos === "semanal") return ts >= seteDiasAtras;
    if (periodoHistoricoTreinos === "mensal") return ts >= inicioMes;
    return true;
  });

  const termoBusca = (document.getElementById("input-busca-historico-treino")?.value || "")
    .trim()
    .toLowerCase();

  if (termoBusca) {
    filtrados = filtrados.filter(c => (c.alunoNome || "").toLowerCase().includes(termoBusca));
  }

  filtrados.sort((a, b) => (b.dataHora || 0) - (a.dataHora || 0));
  ultimosCheckinsFiltrados = filtrados;

  const totalTreinos = filtrados.length;
  const chavesAlunos = new Set();
  const contagemPorAluno = new Map();
  const contagemPorHora = new Map();
  const contagemPorPlano = { mensal: 0, semanal: 0, diario: 0 };
  const diasUnicos = new Set();

  filtrados.forEach((chk) => {
    const alunoRef = (chk.alunoUid && mapaAlunosPorUid.get(chk.alunoUid))
      || (chk.alunoId && mapaAlunosPorId.get(chk.alunoId))
      || null;

    const nomeAluno = chk.alunoNome || alunoRef?.nome || "Aluno";
    const chaveAluno = chk.alunoUid || chk.alunoId || nomeAluno.toLowerCase();
    chavesAlunos.add(chaveAluno);

    const atualCont = contagemPorAluno.get(chaveAluno) || { nome: nomeAluno, total: 0 };
    atualCont.total += 1;
    contagemPorAluno.set(chaveAluno, atualCont);

    const plano = (chk.plano || alunoRef?.plano || "mensal").toLowerCase();
    if (contagemPorPlano[plano] !== undefined) {
      contagemPorPlano[plano] += 1;
    }

    if (chk.dataHora) {
      const d = new Date(chk.dataHora);
      diasUnicos.add(d.toISOString().slice(0, 10));
      const hora = String(d.getHours()).padStart(2, "0");
      contagemPorHora.set(hora, (contagemPorHora.get(hora) || 0) + 1);
    }
  });

  const elTotalTreinos = document.getElementById("hist-total-treinos");
  const elAlunosUnicos = document.getElementById("hist-alunos-unicos");
  const elMediaDia = document.getElementById("hist-media-dia");
  const elHorarioPico = document.getElementById("hist-horario-pico");
  const elPicoQtd = document.getElementById("hist-pico-qtd");
  const elResumoPlanos = document.getElementById("hist-resumo-planos");

  if (elTotalTreinos) elTotalTreinos.textContent = String(totalTreinos);
  if (elAlunosUnicos) {
    elAlunosUnicos.textContent = `${chavesAlunos.size} ${chavesAlunos.size === 1 ? "aluno distinto" : "alunos distintos"}`;
  }

  let divisorDias = 1;
  if (periodoHistoricoTreinos === "semanal") divisorDias = 7;
  else if (periodoHistoricoTreinos === "mensal") divisorDias = Math.max(1, dataAtual.getDate());
  else if (periodoHistoricoTreinos === "todos") divisorDias = Math.max(1, diasUnicos.size);

  const mediaDia = totalTreinos > 0 ? (totalTreinos / divisorDias).toFixed(1).replace(".", ",") : "0";
  if (elMediaDia) elMediaDia.textContent = mediaDia;

  let melhorHora = "--:--";
  let maiorQtdHora = 0;
  contagemPorHora.forEach((qtd, hora) => {
    if (qtd > maiorQtdHora) {
      maiorQtdHora = qtd;
      melhorHora = `${hora}:00`;
    }
  });

  if (elHorarioPico) elHorarioPico.textContent = melhorHora;
  if (elPicoQtd) {
    elPicoQtd.textContent = maiorQtdHora > 0 ? `${maiorQtdHora} ${maiorQtdHora === 1 ? "entrada" : "entradas"}` : "maior movimento";
  }

  if (elResumoPlanos) {
    elResumoPlanos.innerHTML = `
      <p>Mensal: <strong class="text-teal-400">${contagemPorPlano.mensal}</strong></p>
      <p>Semanal: <strong class="text-white">${contagemPorPlano.semanal}</strong> • Diário: <strong class="text-white">${contagemPorPlano.diario}</strong></p>
    `;
  }

  const boxRanking = document.getElementById("hist-ranking-alunos");
  if (boxRanking) {
    const top3 = [...contagemPorAluno.values()]
      .sort((a, b) => b.total - a.total)
      .slice(0, 3);

    if (!top3.length) {
      boxRanking.innerHTML = `<p class="text-slate-500">Sem registos neste período.</p>`;
    } else {
      const medalhas = ["🥇", "🥈", "🥉"];
      boxRanking.innerHTML = top3.map((item, idx) => `
        <div class="bg-[#04090e] border border-slate-800 rounded-xl p-3 flex items-center justify-between">
          <span class="font-semibold text-white truncate">${medalhas[idx] || "•"} ${item.nome}</span>
          <span class="text-teal-400 font-extrabold shrink-0 ml-2">${item.total} ${item.total === 1 ? "treino" : "treinos"}</span>
        </div>
      `).join("");
    }
  }

  const corpoTabela = document.getElementById("tabela-historico-treinos-corpo");
  if (!corpoTabela) return;
  corpoTabela.innerHTML = "";

  if (!filtrados.length) {
    corpoTabela.innerHTML = `<tr><td colspan="5" class="p-4 text-center text-slate-500">Nenhum registo de treino encontrado para este filtro.</td></tr>`;
    return;
  }

  filtrados.forEach((chk) => {
    const alunoRef = (chk.alunoUid && mapaAlunosPorUid.get(chk.alunoUid))
      || (chk.alunoId && mapaAlunosPorId.get(chk.alunoId))
      || null;

    const d = chk.dataHora ? new Date(chk.dataHora) : null;
    const dataFmt = d ? d.toLocaleDateString("pt-MZ") : "---";
    const horaFmt = d ? d.toLocaleTimeString("pt-MZ", { hour: "2-digit", minute: "2-digit" }) : "---";
    const nomeAluno = chk.alunoNome || alunoRef?.nome || "Aluno";
    const plano = chk.plano || alunoRef?.plano || "mensal";

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td class="p-3 text-slate-400 font-mono text-xs">${dataFmt}</td>
      <td class="p-3 text-slate-400 font-mono text-xs">${horaFmt}</td>
      <td class="p-3 font-medium text-white">${nomeAluno}</td>
      <td class="p-3 capitalize text-slate-300">${plano}</td>
      <td class="p-3 text-right">
        <span class="bg-teal-500/20 text-teal-300 text-xs px-2.5 py-1 rounded-full border border-teal-500/30">Autorizado</span>
      </td>
    `;
    corpoTabela.appendChild(tr);
  });
}

function exportarHistoricoCheckinsCSV() {
  if (!ultimosCheckinsFiltrados.length) {
    alert("Não há registos de treinos no período selecionado para exportar.");
    return;
  }

  const linhas = ["Data;Hora;Aluno;Plano;Estado"];
  ultimosCheckinsFiltrados.forEach((chk) => {
    const d = chk.dataHora ? new Date(chk.dataHora) : null;
    const dataFmt = d ? d.toLocaleDateString("pt-MZ") : "";
    const horaFmt = d ? d.toLocaleTimeString("pt-MZ", { hour: "2-digit", minute: "2-digit" }) : "";
    const nome = String(chk.alunoNome || "Aluno").replace(/;/g, ",");
    const plano = String(chk.plano || "mensal").replace(/;/g, ",");
    linhas.push(`${dataFmt};${horaFmt};${nome};${plano};Autorizado`);
  });

  const blob = new Blob(["\uFEFF" + linhas.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `historico-treinos-${periodoHistoricoTreinos}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ============================================================================
// 14. CARTÃO DIGITAL QR CODE DO ALUNO & CHECK-IN POR CÂMARA (1 ENTRADA/DIA)
// ============================================================================
let leitorQRInstancia = null;
let leitorQRActivo = false;
let ultimoScanTexto = "";
let ultimoScanTimestamp = 0;
let alunoCartaoAtual = null;

function gerarPayloadQRAluno(gymId, aluno) {
  const identificadorAluno = aluno.uid || aluno.id;
  return `GYMCONTROL|${gymId}|${identificadorAluno}`;
}

async function abrirCartaoQRAlunoPorId(alunoId) {
  const aluno = await db.alunos.get(Number(alunoId));
  if (aluno) {
    await abrirCartaoQRAluno(aluno);
  }
}

async function abrirCartaoQRAluno(aluno) {
  if (!aluno) return;
  const gymIdSessao = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";
  const academia = await obterContaPorGymId(aluno.gymId || gymIdSessao);
  const gymId = aluno.gymId || academia?.gymId || "";
  const nomeAcademia = academia?.nome || "GYMCONTROL";
  const payload = gerarPayloadQRAluno(gymId, aluno);
  const validadeFmt = aluno.dataExpiracao
    ? new Date(aluno.dataExpiracao).toLocaleDateString("pt-MZ")
    : "Ativa";

  alunoCartaoAtual = { aluno, gymId, nomeAcademia, payload, validadeFmt };

  const elAcad = document.getElementById("qr-cartao-academia");
  const elNome = document.getElementById("qr-cartao-aluno-nome");
  const elPlano = document.getElementById("qr-cartao-aluno-plano");
  const elCod = document.getElementById("qr-cartao-codigo-texto");
  const container = document.getElementById("qr-code-container");

  if (elAcad) elAcad.textContent = nomeAcademia.toUpperCase();
  if (elNome) elNome.textContent = aluno.nome || "Aluno";
  if (elPlano) elPlano.textContent = `Plano ${String(aluno.plano || "mensal").toUpperCase()} • Válido até ${validadeFmt}`;
  if (elCod) elCod.textContent = payload;

  if (container) {
    container.innerHTML = "";
    if (typeof QRCode !== "undefined") {
      new QRCode(container, {
        text: payload,
        width: 190,
        height: 190,
        colorDark: "#020617",
        colorLight: "#ffffff",
        correctLevel: QRCode.CorrectLevel.H
      });
    } else {
      container.innerHTML = `<p class="text-xs text-slate-900 p-3 font-semibold">Código: ${payload}</p>`;
    }
  }

  document.getElementById("modal-cartao-qr")?.classList.remove("hidden");
}

function fecharModalCartaoQR() {
  document.getElementById("modal-cartao-qr")?.classList.add("hidden");
}

function gerarCanvasCartaoCompleto() {
  const qrCanvas = document.querySelector("#qr-code-container canvas");
  const qrImg = document.querySelector("#qr-code-container img");
  if (!qrCanvas && !qrImg) return null;

  const canvas = document.createElement("canvas");
  canvas.width = 540;
  canvas.height = 730;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = "#04090e";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.strokeStyle = "#14b8a6";
  ctx.lineWidth = 6;
  ctx.strokeRect(24, 24, canvas.width - 48, canvas.height - 48);

  ctx.fillStyle = "#2dd4bf";
  ctx.font = "bold 24px sans-serif";
  ctx.textAlign = "center";
  ctx.fillText((alunoCartaoAtual?.nomeAcademia || "GYMCONTROL").toUpperCase(), canvas.width / 2, 85);

  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 32px sans-serif";
  ctx.fillText(alunoCartaoAtual?.aluno?.nome || "Aluno", canvas.width / 2, 138);

  ctx.fillStyle = "#94a3b8";
  ctx.font = "19px sans-serif";
  ctx.fillText(`PASSE DE ACESSO • VÁLIDO ATÉ ${alunoCartaoAtual?.validadeFmt || ""}`, canvas.width / 2, 176);

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(120, 215, 300, 300);

  const fonteQR = qrCanvas || qrImg;
  if (fonteQR) {
    ctx.drawImage(fonteQR, 140, 235, 260, 260);
  }

  ctx.fillStyle = "#cbd5e1";
  ctx.font = "15px monospace";
  ctx.fillText(alunoCartaoAtual?.payload || "", canvas.width / 2, 565);

  ctx.fillStyle = "#2dd4bf";
  ctx.font = "bold 18px sans-serif";
  ctx.fillText("Apresente na receção • Limite: 1 entrada por dia", canvas.width / 2, 622);

  return canvas;
}

function obterImagemBase64Cartao() {
  const canvas = gerarCanvasCartaoCompleto();
  if (canvas) {
    try {
      return {
        dataUrl: canvas.toDataURL("image/png"),
        canvas
      };
    } catch (_) {}
  }

  const qrCanvas = document.querySelector("#qr-code-container canvas");
  if (qrCanvas) {
    try {
      return { dataUrl: qrCanvas.toDataURL("image/png"), canvas: qrCanvas };
    } catch (_) {}
  }

  const qrImg = document.querySelector("#qr-code-container img");
  if (qrImg && qrImg.src) {
    return { dataUrl: qrImg.src, canvas: null };
  }

  return null;
}

function dispararDownloadDataUrl(dataUrl, nomeArquivo) {
  try {
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = nomeArquivo;
    link.rel = "noopener noreferrer";
    link.target = "_blank";
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      if (link.parentNode) link.parentNode.removeChild(link);
    }, 300);
    return true;
  } catch (_) {
    return false;
  }
}

function baixarCartaoQRCodePNG(event) {
  if (event && typeof event.preventDefault === "function") event.preventDefault();

  try {
    const resultado = obterImagemBase64Cartao();
    if (!resultado || !resultado.dataUrl) {
      alert("QR Code ainda não está pronto. Fecha e abre o cartão novamente.");
      return;
    }

    const nomeLimpo = (alunoCartaoAtual?.aluno?.nome || "aluno")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "aluno";

    const nomeArquivo = `cartao-${nomeLimpo}.png`;

    if (window.AndroidBridge && typeof window.AndroidBridge.salvarImagemBase64 === "function") {
      window.AndroidBridge.salvarImagemBase64(resultado.dataUrl, nomeArquivo);
      alert("Cartão QR Code guardado no dispositivo!");
      return;
    }

    const ok = dispararDownloadDataUrl(resultado.dataUrl, nomeArquivo);

    setTimeout(() => {
      if (!ok || /Android/i.test(navigator.userAgent)) {
        const win = window.open("", "_blank");
        if (win && win.document) {
          win.document.write(`
            <!DOCTYPE html>
            <html>
              <head>
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>${nomeArquivo}</title>
                <style>
                  body { margin:0; background:#04090e; color:#fff; font-family:sans-serif; display:flex; flex-direction:column; align-items:center; justify-content:center; min-height:100vh; padding:16px; text-align:center; }
                  img { max-width:100%; height:auto; border-radius:16px; box-shadow:0 10px 30px rgba(0,0,0,.6); }
                  p { color:#94a3b8; font-size:14px; margin-top:14px; }
                </style>
              </head>
              <body>
                <img src="${resultado.dataUrl}" alt="${nomeArquivo}" />
                <p>Se o download não iniciar automaticamente, pressiona a imagem e escolhe <strong>Transferir imagem</strong>.</p>
              </body>
            </html>
          `);
          win.document.close();
        }
      }
    }, 250);
  } catch (err) {
    console.error("Erro ao baixar QR Code:", err);
    alert("Erro ao gerar o PNG: " + (err?.message || "tenta novamente"));
  }
}

async function partilharCartaoQRCode(event) {
  if (event && typeof event.preventDefault === "function") event.preventDefault();

  try {
    const resultado = obterImagemBase64Cartao();
    if (!resultado || !resultado.dataUrl) {
      alert("QR Code ainda não está pronto para partilhar.");
      return;
    }

    const nomeAluno = alunoCartaoAtual?.aluno?.nome || "Aluno";
    const nomeAcademia = alunoCartaoAtual?.nomeAcademia || "GymControl";
    const codigoQR = alunoCartaoAtual?.payload || "";
    const nomeLimpo = nomeAluno
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "aluno";
    const nomeArquivo = `passe-${nomeLimpo}.png`;

    if (window.AndroidBridge && typeof window.AndroidBridge.partilharImagemBase64 === "function") {
      window.AndroidBridge.partilharImagemBase64(resultado.dataUrl, nomeArquivo, `Passe de Acesso — ${nomeAcademia}`);
      return;
    }

    if (resultado.canvas && typeof resultado.canvas.toBlob === "function" && typeof File !== "undefined") {
      const blob = await new Promise((resolve) => resultado.canvas.toBlob(resolve, "image/png"));
      if (blob && navigator.share) {
        const ficheiro = new File([blob], nomeArquivo, { type: "image/png" });
        try {
          if (!navigator.canShare || navigator.canShare({ files: [ficheiro] })) {
            await navigator.share({
              title: `Passe de Acesso — ${nomeAcademia}`,
              text: `Olá ${nomeAluno}! Aqui está o teu passe QR Code (${codigoQR}).`,
              files: [ficheiro]
            });
            return;
          }
        } catch (errFiles) {
          if (errFiles && errFiles.name === "AbortError") return;
        }
      }
    }

    if (navigator.share) {
      try {
        await navigator.share({
          title: `Passe de Acesso — ${nomeAcademia}`,
          text: `Passe de Acesso — ${nomeAcademia}\nAluno: ${nomeAluno}\nCódigo QR: ${codigoQR}`
        });
        return;
      } catch (errText) {
        if (errText && errText.name === "AbortError") return;
      }
    }

    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(codigoQR);
      alert(`Código QR copiado:\n${codigoQR}\n\nPodes colar e enviar no WhatsApp.`);
    } else {
      alert(`Código QR de ${nomeAluno}:\n${codigoQR}`);
    }
  } catch (err) {
    if (err && err.name === "AbortError") return;
    console.error("Erro ao partilhar QR Code:", err);
    alert("Não foi possível abrir o menu de partilha neste dispositivo.");
  }
}

function mostrarFeedbackLeitorQR(tipo, mensagem) {
  const box = document.getElementById("qr-leitor-feedback");
  if (!box) return;
  box.className = "mt-3 p-3.5 rounded-2xl border text-xs sm:text-sm font-semibold";
  if (tipo === "sucesso") {
    box.classList.add("bg-teal-500/15", "text-teal-200", "border-teal-400/50");
  } else if (tipo === "aviso") {
    box.classList.add("bg-amber-500/15", "text-amber-200", "border-amber-400/50");
  } else {
    box.classList.add("bg-rose-500/15", "text-rose-200", "border-rose-400/50");
  }
  box.textContent = mensagem;
  box.classList.remove("hidden");
}

async function abrirLeitorQRCode() {
  const modal = document.getElementById("modal-leitor-qr");
  const feedback = document.getElementById("qr-leitor-feedback");
  const inputManual = document.getElementById("qr-codigo-manual");
  if (feedback) feedback.classList.add("hidden");
  if (inputManual) inputManual.value = "";
  modal?.classList.remove("hidden");

  if (typeof Html5Qrcode === "undefined") {
    mostrarFeedbackLeitorQR("aviso", "Leitor de câmara indisponível sem internet. Usa o campo de código manual abaixo.");
    return;
  }

  try {
    leitorQRInstancia = new Html5Qrcode("qr-reader-viewport");
    leitorQRActivo = true;
    await leitorQRInstancia.start(
      { facingMode: "environment" },
      { fps: 10, qrbox: { width: 220, height: 220 } },
      async (textoLido) => {
        const agora = Date.now();
        if (textoLido === ultimoScanTexto && agora - ultimoScanTimestamp < 3500) return;
        ultimoScanTexto = textoLido;
        ultimoScanTimestamp = agora;
        await validarERegistarCheckinQR(textoLido);
      },
      () => {}
    );
  } catch (_) {
    leitorQRActivo = false;
    mostrarFeedbackLeitorQR("aviso", "Não foi possível iniciar a câmara. Verifica a permissão da câmara ou cola o código abaixo.");
  }
}

async function fecharLeitorQRCode() {
  if (leitorQRInstancia && leitorQRActivo) {
    try {
      await leitorQRInstancia.stop();
      await leitorQRInstancia.clear();
    } catch (_) {}
  }
  leitorQRActivo = false;
  document.getElementById("modal-leitor-qr")?.classList.add("hidden");
}

async function processarCodigoQRManual() {
  const input = document.getElementById("qr-codigo-manual");
  const valor = (input?.value || "").trim();
  if (!valor) return;
  await validarERegistarCheckinQR(valor);
}

async function validarERegistarCheckinQR(textoQR) {
  if (aProcessarQR) return;
  aProcessarQR = true;

  try {
    const partes = String(textoQR || "").trim().split("|");
    if (partes.length < 3 || partes[0] !== "GYMCONTROL") {
      mostrarFeedbackLeitorQR("erro", "QR Code inválido ou não pertence ao GymControl.");
      return;
    }

    const [, gymIdQR, alunoIdQR] = partes;
    const gymIdAtivo = localStorage.getItem(CHAVE_SESSAO_LOCAL) || (await db.config.get("academia_principal"))?.gymId || "";

    if (!gymIdAtivo || gymIdQR !== gymIdAtivo) {
      mostrarFeedbackLeitorQR("erro", "Acesso negado: este cartão pertence a outra academia.");
      return;
    }

    const todosAlunos = await db.alunos.toArray();
    const aluno = todosAlunos.find(
      (a) => a.gymId === gymIdAtivo && (String(a.uid) === String(alunoIdQR) || String(a.id) === String(alunoIdQR))
    );

    if (!aluno) {
      mostrarFeedbackLeitorQR("erro", "Aluno não encontrado na base de dados desta academia.");
      return;
    }

    const agora = Date.now();
    if (aluno.dataExpiracao && aluno.dataExpiracao < agora) {
      const expFmt = new Date(aluno.dataExpiracao).toLocaleDateString("pt-MZ");
      mostrarFeedbackLeitorQR("erro", `Bloqueado: Mensalidade de ${aluno.nome} expirou em ${expFmt}.`);
      if (typeof window.mostrarFeedbackCheckin === "function") {
        window.mostrarFeedbackCheckin("erro", `Entrada bloqueada: mensalidade de ${aluno.nome} expirada em ${expFmt}.`, aluno);
      }
      return;
    }

    const hojeInicio = new Date().setHours(0, 0, 0, 0);
    const todosCheckins = await db.checkins.toArray();
    const checkinHojeExistente = todosCheckins.find((c) =>
      c.gymId === gymIdAtivo &&
      c.dataHora >= hojeInicio &&
      (c.alunoId === aluno.id || (aluno.uid && c.alunoUid === aluno.uid))
    );

    if (checkinHojeExistente) {
      const horaAnterior = new Date(checkinHojeExistente.dataHora).toLocaleTimeString("pt-MZ", { hour: "2-digit", minute: "2-digit" });
      const msgLimite = `Limite diário atingido: ${aluno.nome} já realizou o seu 1 check-in diário hoje às ${horaAnterior}.`;
      mostrarFeedbackLeitorQR("aviso", msgLimite);
      if (typeof window.mostrarFeedbackCheckin === "function") {
        window.mostrarFeedbackCheckin("aviso", msgLimite);
      }
      return;
    }

    const checkinUid = gerarUidUnico("chk");
    const alunoUid = aluno.uid || null;

    const checkinId = await db.checkins.add({
      uid: checkinUid,
      gymId: gymIdAtivo,
      alunoUid,
      alunoId: aluno.id,
      alunoNome: aluno.nome,
      plano: aluno.plano || "mensal",
      dataHora: agora,
      sincronizado: 0
    });

    const checkinSalvo = await db.checkins.get(checkinId);
    if (navigator.onLine && supabaseClient) {
      enviarCheckinParaNuvem(checkinSalvo, alunoUid).catch(() => {});
    }

    const horaFormatada = new Date(agora).toLocaleTimeString("pt-MZ", { hour: "2-digit", minute: "2-digit" });
    const validadeFmt = aluno.dataExpiracao ? new Date(aluno.dataExpiracao).toLocaleDateString("pt-MZ") : "Ativa";
    const msgSucesso = `Entrada autorizada: ${aluno.nome} (${horaFormatada}) • Válido até ${validadeFmt}`;

    mostrarFeedbackLeitorQR("sucesso", msgSucesso);
    if (typeof window.mostrarFeedbackCheckin === "function") {
      window.mostrarFeedbackCheckin("sucesso", msgSucesso);
    }

    await carregarCheckinsHoje();
    await carregarHistoricoTreinos();
  } finally {
    aProcessarQR = false;
  }
}
