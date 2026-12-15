// framyo.js — o servidor do Framyo, morando dentro do Framety sem mexer nele.
//
// O Framyo (programa em janela para o DaVinci + painel no Premiere) conversa
// só com estas rotas, em /api/framyo/…:
//   · usuários do Framyo e o painel admin (criar, editar, atribuir projetos);
//   · a conta Frame.io da empresa, conectada uma vez pelo admin (OAuth Web App
//     da Adobe) — os tokens ficam aqui, nunca nos computadores;
//   · os comentários: o Frame.io avisa este servidor (webhook) e os programas
//     perguntam a cada 5 s o que chegou de novo;
//   · o envio de versões: o programa sobe o arquivo direto para o Frame.io
//     (URLs assinadas) e este servidor empilha como nova versão.
//
// Isolamento do site: tabela própria (framyo_store) no mesmo Postgres — a
// tabela `store` do Framety nunca é lida nem gravada daqui —, arquivo próprio
// em desenvolvimento (framyo-db.json) e um roteador montado antes do
// express.json do site, com seu próprio leitor de JSON. Um erro aqui responde
// 500 nesta rota e não passa adiante.
'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { montarPosts } = require('./framyo-posts');
const { montarChat } = require('./framyo-chat');
const { montarYoutube, EVENTS: EVENTOS_YOUTUBE } = require('./framyo-youtube');
const { montarInstagram } = require('./framyo-instagram');
const { montarTasky } = require('./tasky-server');
const { montarMeets } = require('./framyo-meets');
const { apagarVersao, resumoPasta, apagarPasta } = require('./framyo-apagar');
let chatApi = null;            // montado junto com as rotas; o /eventos consulta o resumo do chat
let postsApi = null;           // idem: avisos de post aprovado (?posts=N no /eventos)
let taskyApi = null;           // tasks novas para a equipe (?tasky=N no /eventos)

// As duas variáveis de endereço existem só para os testes (um Frame.io falso).
const FRAMEIO = process.env.FRAMYO_TESTE_FRAMEIO || 'https://api.frame.io/v4';
const IMS = process.env.FRAMYO_TESTE_IMS || 'https://ims-na1.adobelogin.com/ims';
const ESCOPOS = 'openid,email,profile,offline_access,additional_info.roles';
const CLIENT_ID = process.env.FRAMEIO_CLIENT_ID || '066f605842ce4858b5471f0b56513cde';
const URL_PUBLICA = (process.env.FRAMYO_URL_PUBLICA || 'https://www.framety.com.br').replace(/\/+$/, '');
const RETORNO = `${URL_PUBLICA}/api/framyo/frameio/callback`;
const EVENTOS_WEBHOOK = ['comment.created', ...EVENTOS_YOUTUBE];
const MAX_EVENTOS = 3000;             // o feed guarda os últimos N comentários
const ESPERA_NOME_MS = Number(process.env.FRAMYO_TESTE_ESPERA_NOME_MS) || 4000;   // nova tentativa do nome do revisor
const SESSAO_DIAS = 90;
// Impressão (SHA-256) da chave de publicação do construir.py — ver publicador().
const IMPRESSAO_CHAVE_PUBLICAR = '4cb8af34d51936d746114ad8d7416a921abac432a3d97bdfc030eae3296a8eb3';

// ── utilidades ────────────────────────────────────────────────────────────────
const agora = () => new Date().toISOString();
const novoId = (p) => p + crypto.randomBytes(6).toString('hex');
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

function hashSenha(senha) {
  const sal = crypto.randomBytes(16).toString('hex');
  return `scrypt:${sal}:${crypto.scryptSync(senha, sal, 64).toString('hex')}`;
}
function confereSenha(senha, guardada) {
  const [, sal, hash] = String(guardada || '').split(':');
  if (!sal || !hash) return false;
  const a = crypto.scryptSync(String(senha), sal, 64);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
// Rubens decidiu (15/12/2026) que os administradores veem as senhas no Tasky.
// Quem entra continua sendo conferido pelo resumo acima (senha); ao lado fica
// uma cópia cifrada (senha_v), que só este servidor abre: a chave vem do
// ambiente e nunca vai para o banco nem para as cópias. Se ela mudar, as senhas
// somem do painel e voltam quando a pessoa entrar de novo; ninguém perde acesso.
const chaveDasSenhas = (() => {
  const base = process.env.FRAMYO_CHAVE_SENHAS || process.env.DATABASE_URL || '';
  return base ? Buffer.from(crypto.hkdfSync('sha256', base, 'frameplus', 'senhas-visiveis', 32)) : null;
})();
function selarSenha(senha) {
  if (!chaveDasSenhas) return null;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', chaveDasSenhas, iv);
  const dados = Buffer.concat([c.update(String(senha), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), dados].map((x) => x.toString('base64')).join('.');
}
function verSenha(u) {
  if (!chaveDasSenhas || !u.senha_v) return null;
  try {
    const [iv, marca, dados] = String(u.senha_v).split('.').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', chaveDasSenhas, iv); d.setAuthTag(marca);
    return Buffer.concat([d.update(dados), d.final()]).toString('utf8');
  } catch { return null; }
}
function definirSenha(u, senha) { u.senha = hashSenha(String(senha)); u.senha_v = selarSenha(senha); return u; }
// Ao entrar, a senha já foi conferida: guarda a cópia de quem ainda não tem.
function lembrarSenha(u, senha) { if (verSenha(u) !== String(senha)) u.senha_v = selarSenha(senha); }
const limpaTexto = (s, n) => (typeof s === 'string' ? s.trim().slice(0, n) : '');
// "@geovanna": letras, números, ponto, hífen e sublinhado; sempre minúsculo.
const limpaApelido = (s) => limpaTexto(s, 40).replace(/^@+/, '').toLowerCase();
const apelidoValido = (s) => /^[a-z0-9._-]{2,40}$/.test(s);

function usuarioPublico(u) {
  return { id: u.id, nome: u.nome, usuario: u.usuario, admin: !!u.admin, ativo: u.ativo !== false,
           marketing: !u.admin && !!u.marketing, papel: u.admin ? 'admin' : u.marketing ? 'marketing' : 'editor',
           equipe: u.equipe || null, tasky: !!u.tasky, projetos: u.projetos || [],
           abas: Array.isArray(u.abas) ? u.abas : null, criado_em: u.criado_em,
           versao: u.versao || null, visto_em: u.visto_em || null, forcar_atualizacao: u.forcar_atualizacao || null };
}

// "1.10.0" > "1.9.2"
function compararVersoes(a, b) {
  const pa = String(a || '0').split('.').map(Number), pb = String(b || '0').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

// ── armazenamento ─────────────────────────────────────────────────────────────
const VAZIO = () => ({
  usuarios: [],
  sessoes: {},                 // hash do token -> { usuario_id, criado_em }
  config: { notificacoes: 'todos' },   // 'todos' | 'atribuidos'
  frameio: null,               // { access_token, refresh_token, expira_em, conta_id, conta_nome, webhooks: [] }
  oauth_estados: {},           // state -> { criado_em } (login em andamento)
  responsaveis: {},            // id do vídeo ou da pilha de versões -> id do usuário
  eventos: [],
  envios: [],                  // o que a equipe subiu pelo Framyo (feed do Início), mais novo primeiro
  envios_abertos: {},          // chave idempotente -> upload assinado/conclusão (limpeza automática)
  apagados: [],                // o que foi apagado pelo FramePlus (para restaurar), mais novo primeiro
  seq: 0,
});
const VAZIO_TASKY = () => ({ usuarios: [], sessoes: {}, tasky: {}, google: {} });

const DIAS_DE_COPIA = 30;             // cópias diárias guardadas (framyo_backup)

const COPIA_MS = Number(process.env.FRAMYO_COPIA_MS) || 10 * 60000;      // no máximo uma cópia inteira a cada 10 min

// O banco é um objeto só na memória, guardado no Postgres em partes: uma linha
// por chave do primeiro nível (usuarios, sessoes, chat, meets, youtube…). Cada
// gravação leva só as partes que mudaram, numa transação. (Antes ia tudo, duas
// vezes: aprovar uma pessoa esperava regravar as reuniões e o chat inteiros.)
// A tabela antiga (*_store, tudo numa linha) e a cópia do dia são refeitas
// dentro do próprio banco, por trás, sem ninguém esperar.
// Voltar para um servidor anterior a isto: ele lê *_store. Para depois avançar
// de novo sem perder o que ele gravou, esvazie *_partes antes.
function criarLoja({ pool, arquivo, produto = 'framyo', vazio = VAZIO }) {
  const nomes = produto === 'tasky'
    ? { store: 'tasky_store', partes: 'tasky_partes', backup: 'tasky_backup', constraint: 'tasky_uma_linha', log: 'tasky' }
    : { store: 'framyo_store', partes: 'framyo_partes', backup: 'framyo_backup', constraint: 'framyo_uma_linha', log: 'framyo' };
  let dados = null;
  let pronto = null;
  let gravando = Promise.resolve();
  let gravados = new Map();            // chave -> impressão do que está no banco
  let esperaCopia = null;
  const impressao = (s) => crypto.createHash('sha1').update(s).digest('base64');

  async function carregar() {
    if (pool) {
      await pool.query(`CREATE TABLE IF NOT EXISTS ${nomes.store} (
        id INTEGER PRIMARY KEY DEFAULT 1, data JSONB NOT NULL, CONSTRAINT ${nomes.constraint} CHECK (id = 1))`);
      await pool.query(`CREATE TABLE IF NOT EXISTS ${nomes.backup} (
        dia DATE PRIMARY KEY, data JSONB NOT NULL, gravado_em TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await pool.query(`CREATE TABLE IF NOT EXISTS ${nomes.partes} (
        chave TEXT PRIMARY KEY, data JSONB NOT NULL, gravado_em TIMESTAMPTZ NOT NULL DEFAULT now())`);
      const p = await pool.query(`SELECT chave, data FROM ${nomes.partes}`);
      gravados = new Map();
      if (p.rows.length) {
        dados = {};
        for (const l of p.rows) { dados[l.chave] = l.data; gravados.set(l.chave, impressao(JSON.stringify(l.data))); }
      } else {                         // primeira vez neste formato: a próxima gravação leva todas as partes, juntas
        const r = await pool.query(`SELECT data FROM ${nomes.store} WHERE id = 1`);
        dados = r.rows.length ? r.rows[0].data : vazio();
      }
    } else if (fs.existsSync(arquivo)) {
      // Arquivo ilegível: para aqui (sem trocar por um banco vazio na próxima gravação).
      dados = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    } else {
      dados = vazio();
    }
    dados = Object.assign(vazio(), dados);
  }

  // Fotografa agora o que mudou; devolve a função que grava (pode ser repetida se o banco falhar).
  function preparar() {
    if (!pool) {
      const copia = JSON.stringify(dados);
      return async () => { fs.writeFileSync(arquivo + '.tmp', copia); fs.renameSync(arquivo + '.tmp', arquivo); };
    }
    const mudou = [], vivas = new Set();
    for (const chave of Object.keys(dados)) {
      const texto = JSON.stringify(dados[chave]);
      if (texto === undefined) continue;
      vivas.add(chave);
      const marca = impressao(texto);
      if (gravados.get(chave) !== marca) mudou.push({ chave, texto, marca });
    }
    const sumiu = [...gravados.keys()].filter((k) => !vivas.has(k));
    return async () => {
      if (!mudou.length && !sumiu.length) return;
      // Um comando só: ou entram todas as partes, ou nenhuma.
      const tirar = `DELETE FROM ${nomes.partes} WHERE chave = ANY($1::text[])`;
      if (!mudou.length) await pool.query(tirar, [sumiu]);
      else {
        const linhas = mudou.map((_, i) => `($${i * 2 + 2}, $${i * 2 + 3}::jsonb, now())`).join(', ');
        await pool.query(`WITH tirar AS (${tirar}) INSERT INTO ${nomes.partes} (chave, data, gravado_em) VALUES ${linhas}
                          ON CONFLICT (chave) DO UPDATE SET data = EXCLUDED.data, gravado_em = EXCLUDED.gravado_em`,
                         [sumiu, ...mudou.flatMap((m) => [m.chave, m.texto])]);
      }
      for (const m of mudou) gravados.set(m.chave, m.marca);
      for (const k of sumiu) gravados.delete(k);
      if (!esperaCopia) { esperaCopia = setTimeout(() => { esperaCopia = null; copiar(); }, COPIA_MS); esperaCopia.unref(); }
    };
  }

  // Uma cópia por dia (a última fica), dos últimos 30 dias. O banco junta as partes sozinho.
  async function copiar() {
    const dia = new Date().toISOString().slice(0, 10);
    try {
      await pool.query(`WITH tudo AS (SELECT jsonb_object_agg(chave, data) AS data FROM ${nomes.partes} HAVING count(*) > 0),
                        antiga AS (INSERT INTO ${nomes.store} (id, data) SELECT 1, data FROM tudo
                                   ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data)
                        INSERT INTO ${nomes.backup} (dia, data) SELECT $1::date, data FROM tudo
                        ON CONFLICT (dia) DO UPDATE SET data = EXCLUDED.data, gravado_em = now()`, [dia]);
      await pool.query(`DELETE FROM ${nomes.backup} WHERE dia < CURRENT_DATE - $1::int`, [DIAS_DE_COPIA]);
    } catch (e) { console.error(`[${nomes.log}] cópia de segurança:`, e.message); }
  }

  // Uma gravação por vez: quem pede enquanto outra está rodando entra todo na
  // PRÓXIMA, que copia os dados só ao começar.
  // (Antes cada pedido tinha a sua, uma atrás da outra: com a equipe usando, o
  // cadastro de um usuário esperava dezenas de gravações para responder.)
  // Se o banco recusar (3 tentativas), quem pediu recebe o erro — a tela
  // avisa em vez de mostrar "salvo" com o dado perdido. A fila segue.
  let proxima = null;
  function salvar() {
    if (proxima) return proxima;
    const esta = proxima = gravando.then(async () => {
      proxima = null;                    // daqui em diante, mudança nova vai para a seguinte
      const gravar = preparar();
      for (let i = 0; ; i++) {
        try { return await gravar(); } catch (e) {
          console.error(`[${nomes.log}] erro ao gravar (tentativa ${i + 1}):`, e.message);
          if (i >= 2) throw Object.assign(new Error('Não foi possível salvar no banco agora. Tente de novo em instantes.'), { status: 503 });
          await new Promise((ok) => setTimeout(ok, 500 * 2 ** i));
        }
      }
    });
    gravando = esta.catch(() => {});
    return esta;
  }

  return {
    // Se o banco falhar ao ligar, a próxima requisição tenta de novo.
    pronto: () => (pronto = pronto || carregar().catch((e) => {
      pronto = null;
      console.error(`[${nomes.log}] erro ao carregar:`, e.message);
      throw Object.assign(new Error(`O banco do ${produto === 'tasky' ? 'Tasky' : 'FramePlus'} não respondeu. Tente de novo em instantes.`), { status: 503 });
    })),
    get dados() { return dados; },
    salvar,
  };
}

// ── Frame.io ──────────────────────────────────────────────────────────────────
function criarFrameio(loja) {
  // Client Secret da Adobe: a variável do Render vale primeiro; sem ela, o que
  // o admin cadastrou pelo Framyo (Admin > Frame.io). Nunca sai do servidor.
  const segredo = () => process.env.FRAMEIO_CLIENT_SECRET || loja.dados.client_secret || '';

  async function trocarToken(parametros) {
    const corpo = new URLSearchParams(Object.assign({ client_id: CLIENT_ID, client_secret: segredo() }, parametros));
    const r = await fetch(`${IMS}/token/v3`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: corpo,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(j.error_description || j.error || `Adobe respondeu ${r.status}`);
    return j;
  }

  function guardarTokens(j) {
    const f = loja.dados.frameio || (loja.dados.frameio = { webhooks: [] });
    f.access_token = j.access_token;
    if (j.refresh_token) f.refresh_token = j.refresh_token;
    f.expira_em = Date.now() + (Number(j.expires_in) || 3600) * (j.expires_in > 86400 ? 1 : 1000);
  }

  let renovando = null;
  async function token() {
    const f = loja.dados.frameio;
    if (!f || !f.refresh_token) throw Object.assign(new Error('A conta Frame.io ainda não foi conectada.'), { status: 409 });
    if (f.access_token && f.expira_em - Date.now() > 120000) return f.access_token;
    renovando = renovando || trocarToken({ grant_type: 'refresh_token', refresh_token: f.refresh_token })
      .then((j) => { guardarTokens(j); return loja.salvar().catch(() => {}); })
      .finally(() => { renovando = null; });
    await renovando;
    return loja.dados.frameio.access_token;
  }

  async function api(metodo, caminho, corpo, tentativa = 0, cabecalhos = null) {
    const r = await fetch(caminho.startsWith('http') ? caminho : FRAMEIO + caminho, {
      method: metodo,
      headers: Object.assign({ Authorization: `Bearer ${await token()}` },
                             corpo ? { 'Content-Type': 'application/json' } : {}, cabecalhos || {}),
      body: corpo ? JSON.stringify(corpo) : undefined,
    });
    if (r.status === 429 && tentativa < 4) {           // limite da API: espera e tenta de novo
      await new Promise((ok) => setTimeout(ok, 1000 * 2 ** tentativa));
      return api(metodo, caminho, corpo, tentativa + 1, cabecalhos);
    }
    if (r.status === 401 && tentativa === 0 && loja.dados.frameio) {   // token vencido antes da hora
      loja.dados.frameio.expira_em = 0;
      return api(metodo, caminho, corpo, 1, cabecalhos);
    }
    if (r.status === 204) return {};
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (j.errors && j.errors.map((e) => e.detail || e.title).join('; ')) || j.message || `Frame.io respondeu ${r.status}`;
      throw Object.assign(new Error(msg), { status: r.status >= 500 ? 502 : r.status });
    }
    return j;
  }

  // Todas as páginas de uma listagem.
  async function tudo(caminho) {
    const itens = [];
    let proximo = caminho + (caminho.includes('?') ? '&' : '?') + 'page_size=100';
    for (let i = 0; proximo && i < 50; i++) {
      const j = await api('GET', proximo);
      itens.push(...(j.data || []));
      proximo = j.links && j.links.next ? (j.links.next.startsWith('http') ? j.links.next : FRAMEIO.replace(/\/v4$/, '') + j.links.next) : null;
    }
    return itens;
  }

  const conta = () => {
    const id = loja.dados.frameio && loja.dados.frameio.conta_id;
    if (!id) throw Object.assign(new Error('A conta Frame.io ainda não foi conectada.'), { status: 409 });
    return id;
  };

  return { trocarToken, guardarTokens, api, tudo, conta };
}

// ── o roteador ────────────────────────────────────────────────────────────────
function roteador({ pool, dir, senhaDoConsoleConfere }) {
  const loja = criarLoja({ pool, arquivo: process.env.FRAMYO_DB_FILE || path.join(dir, 'framyo-db.json') });
  const lojaTasky = criarLoja({
    pool,
    arquivo: process.env.TASKY_DB_FILE || path.join(dir, 'tasky-db.json'),
    produto: 'tasky',
    vazio: VAZIO_TASKY,
  });
  const fio = criarFrameio(loja);
  const r = express.Router();
  const D = () => loja.dados;

  loja.pronto().catch((e) => console.error('[framyo] erro ao carregar:', e.message));
  lojaTasky.pronto().catch((e) => console.error('[tasky] erro ao carregar:', e.message));

  // O corpo cru é guardado para conferir a assinatura dos avisos do Frame.io.
  r.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.corpoCru = buf; } }));
  r.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    loja.pronto().then(() => next(), next);
  });

  const envolve = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => {
    if (!e.status) console.error('[framyo]', req.method, req.path, e);
    res.status(e.status || 500).json({ erro: e.status ? e.message : 'Erro interno no servidor do FramePlus.' });
  });
  const falha = (status, msg) => Object.assign(new Error(msg), { status });

  // Responsável por um vídeo: um dos usuários ativos do Framyo.
  const pessoa = (uid) => {
    const u = uid && D().usuarios.find((x) => x.id === uid && x.ativo !== false);
    return u ? { id: u.id, nome: u.nome, usuario: u.usuario } : null;
  };
  const responsavelDe = (...ids) => {
    for (const id of ids) { const p = id && pessoa(D().responsaveis[id]); if (p) return p; }
    return null;
  };

  // ── sessão ──────────────────────────────────────────────────────────────────
  function autenticar(req, res, next) {
    const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    let s = t && D().sessoes[hashToken(t)];
    if (s && Date.parse(s.criado_em) < Date.now() - SESSAO_DIAS * 864e5) { delete D().sessoes[hashToken(t)]; s = null; }   // vencida
    const u = s && D().usuarios.find((x) => x.id === s.usuario_id && x.ativo !== false);
    if (!u) return res.status(401).json({ erro: 'Sessão expirada. Entre de novo.' });
    req.usuario = u;
    req.tokenHash = hashToken(t);
    // Marketing: só o calendário. Nada de Frame.io (projetos, vídeos, comentários, links, envios, Início).
    if (u.marketing && !u.admin && /^\/(projetos|pastas|arquivos|busca|midia|versoes|comentarios|mover|empilhar|pilhas|links|envios|feed|responsaveis|chat|youtube)(\/|$)/.test(req.path)) {
      return res.status(403).json({ erro: 'O acesso de marketing é só o calendário de posts.' });
    }
    // O programa se identifica no User-Agent ("Framyo/1.4.0"):
    // o admin vê a versão de cada pessoa.
    // Fica na memória e vai junto no próximo salvamento.
    const v = /Framyo\/(\d+(?:\.\d+){1,3})/.exec(String(req.headers['user-agent'] || ''));
    if (v) {
      u.versao = v[1];
      delete u.sistema;                          // (de quando havia versão para Mac)
      u.visto_em = agora();
      if (u.forcar_atualizacao && compararVersoes(v[1], u.forcar_atualizacao) >= 0) delete u.forcar_atualizacao;
    }
    next();
  }
  const soAdmin = (req, res, next) => (req.usuario.admin ? next() : res.status(403).json({ erro: 'Só administradores.' }));

  function abrirSessao(u) {
    const t = crypto.randomBytes(32).toString('hex');
    const limite = Date.now() - SESSAO_DIAS * 864e5;
    for (const [k, s] of Object.entries(D().sessoes)) if (Date.parse(s.criado_em) < limite) delete D().sessoes[k];
    D().sessoes[hashToken(t)] = { usuario_id: u.id, criado_em: agora() };
    return t;
  }

  const tentativas = new Map();
  // Até 10 tentativas erradas por IP a cada 15 min (as certas não contam).
  function limiteDeLogin(ip) {
    const t = Date.now();
    const lista = (tentativas.get(ip) || []).filter((x) => t - x < 15 * 60000);
    tentativas.set(ip, lista);
    if (tentativas.size > 10000) tentativas.clear();
    return lista.length < 10;
  }
  const errou = (ip) => (tentativas.get(ip) || tentativas.set(ip, []).get(ip)).push(Date.now());

  r.get('/estado', (req, res) => {
    res.json({ ok: true, precisa_configurar: D().usuarios.length === 0,
               frameio_conectado: !!(D().frameio && D().frameio.refresh_token),
               transferencias_versao: 2 });
  });

  // Primeiro admin: só enquanto não há nenhum usuário, e só com a senha do
  // console do Framety — ninguém de fora "adota" o Framyo depois do deploy.
  r.post('/configurar', envolve(async (req, res) => {
    if (D().usuarios.length) throw falha(409, 'O FramePlus já foi configurado.');
    if (!limiteDeLogin(req.ip)) throw falha(429, 'Muitas tentativas. Espere 15 minutos.');
    if (!senhaDoConsoleConfere(String((req.body || {}).senha_framety || ''))) { errou(req.ip); throw falha(403, 'Senha do console do Framety incorreta.'); }
    const u = novoUsuario(req.body || {}, true);
    D().usuarios.push(u);
    const token = abrirSessao(u);
    await loja.salvar();
    res.json({ token, usuario: usuarioPublico(u) });
  }));

  r.post('/login', envolve(async (req, res) => {
    if (!limiteDeLogin(req.ip)) throw falha(429, 'Muitas tentativas. Espere 15 minutos.');
    const apelido = limpaApelido((req.body || {}).usuario);
    const u = D().usuarios.find((x) => x.usuario === apelido);
    if (!u || u.ativo === false || !confereSenha((req.body || {}).senha || '', u.senha)) { errou(req.ip); throw falha(401, 'Usuário ou senha incorretos.'); }
    lembrarSenha(u, req.body.senha);
    const token = abrirSessao(u);
    await loja.salvar();
    res.json({ token, usuario: usuarioPublico(u), config: D().config });
  }));

  r.post('/logout', autenticar, envolve(async (req, res) => {
    delete D().sessoes[req.tokenHash];
    await loja.salvar();
    res.json({ ok: true });
  }));

  r.get('/eu', autenticar, (req, res) => {
    res.json({ usuario: usuarioPublico(req.usuario), config: D().config, seq: D().seq,
               frameio_conectado: !!(D().frameio && D().frameio.refresh_token),
               segredo_cadastrado: !!(process.env.FRAMEIO_CLIENT_SECRET || D().client_secret),
               frameio_conta: D().frameio ? D().frameio.conta_nome || null : null });
  });

  r.post('/senha', autenticar, envolve(async (req, res) => {
    const { atual, nova } = req.body || {};
    if (!confereSenha(atual || '', req.usuario.senha)) throw falha(403, 'Senha atual incorreta.');
    if (String(nova || '').length < 6) throw falha(400, 'A senha nova precisa de pelo menos 6 caracteres.');
    definirSenha(req.usuario, nova);
    await loja.salvar();
    res.json({ ok: true });
  }));

  // ── admin: usuários e configurações ─────────────────────────────────────────
  const limpaAbas = (abas) => [...new Set((Array.isArray(abas) ? abas : []).map(String)
    .filter(x => /^[a-z0-9_-]{2,40}$/.test(x)).slice(0, 50))];
  // A mesma regra da tela do programa: sem lista, vale o padrão (marketing só vê o calendário).
  const temAba = (u, aba) => Array.isArray(u.abas) ? u.abas.includes(aba) : !(u.marketing && !u.admin);
  function novoUsuario(b, admin) {
    const usuario = limpaApelido(b.usuario);
    if (!apelidoValido(usuario)) throw falha(400, 'Usuário: 2 a 40 letras minúsculas, números, ponto, hífen ou sublinhado.');
    if (D().usuarios.some((x) => x.usuario === usuario)) throw falha(409, `Já existe o usuário @${usuario}.`);
    if (String(b.senha || '').length < 6) throw falha(400, 'A senha precisa de pelo menos 6 caracteres.');
    return { id: novoId('u_'), nome: limpaTexto(b.nome, 80) || usuario, usuario, ...definirSenha({}, b.senha),
             admin: !!admin, marketing: !admin && b.papel === 'marketing', ativo: true, projetos: [],
             abas: Array.isArray(b.abas) ? limpaAbas(b.abas) : null, criado_em: agora() };
  }
  const admins = () => D().usuarios.filter((x) => x.admin && x.ativo !== false);

  // Todos os usuários ativos (sem senha nem papel) — para escolher o responsável.
  r.get('/pessoas', autenticar, (req, res) => {
    res.json({ pessoas: D().usuarios.filter((x) => x.ativo !== false).map((x) => pessoa(x.id)) });
  });

  r.put('/responsaveis/:id', autenticar, envolve(async (req, res) => {
    const alvo = limpaTexto(req.params.id, 80);
    const uid = (req.body || {}).usuario_id;
    if (!alvo) throw falha(400, 'Vídeo inválido.');
    if (uid) {
      if (!pessoa(uid)) throw falha(404, 'Esse usuário não existe ou está desativado.');
      D().responsaveis[alvo] = uid;
    } else {
      delete D().responsaveis[alvo];
    }
    await loja.salvar();
    res.json({ responsavel: pessoa(uid) });
  }));

  r.get('/usuarios', autenticar, soAdmin, (req, res) => res.json({ usuarios: D().usuarios.map(usuarioPublico) }));

  r.post('/usuarios', autenticar, soAdmin, envolve(async (req, res) => {
    const b0 = req.body || {};
    const u = novoUsuario(b0, b0.papel ? b0.papel === 'admin' : !!b0.admin);
    if (Array.isArray(req.body.projetos)) u.projetos = req.body.projetos.map(String).slice(0, 500);
    D().usuarios.push(u);
    await loja.salvar();
    res.json({ usuario: usuarioPublico(u) });
  }));

  // Admin força a atualização no computador da pessoa: a bandeja dela vê no
  // próximo /eventos (5 s), baixa e instala sozinha, com uma barrinha no canto.
  // Todos de uma vez: quem está ativo e atrás da versão publicada.
  r.post('/usuarios/atualizar-todos', autenticar, soAdmin, envolve(async (req, res) => {
    const pub = D().atualizacao;
    if (!pub || !pub.versao) throw falha(409, 'Nenhuma versão publicada ainda.');
    const alvo = D().usuarios.filter((u) => u.ativo !== false && (!u.versao || compararVersoes(u.versao, pub.versao) < 0));
    for (const u of alvo) u.forcar_atualizacao = pub.versao;
    await loja.salvar();
    res.json({ ok: true, versao: pub.versao, usuarios: alvo.map((u) => u.usuario) });
  }));

  r.post('/usuarios/:id/atualizar', autenticar, soAdmin, envolve(async (req, res) => {
    const u = D().usuarios.find((x) => x.id === req.params.id);
    if (!u) throw falha(404, 'Usuário não encontrado.');
    const pub = D().atualizacao;
    if (!pub || !pub.versao) throw falha(409, 'Nenhuma versão publicada. Publique em Admin › Atualizações.');
    if (u.versao && compararVersoes(u.versao, pub.versao) >= 0) throw falha(409, `@${u.usuario} já está na versão ${u.versao}.`);
    u.forcar_atualizacao = pub.versao;
    await loja.salvar();
    res.json({ ok: true, usuario: usuarioPublico(u) });
  }));

  r.put('/usuarios/:id', autenticar, soAdmin, envolve(async (req, res) => {
    const u = D().usuarios.find((x) => x.id === req.params.id);
    if (!u) throw falha(404, 'Usuário não encontrado.');
    const b = req.body || {};
    if (b.nome !== undefined) u.nome = limpaTexto(b.nome, 80) || u.usuario;
    if (b.usuario !== undefined) {
      const novo = limpaApelido(b.usuario);
      if (!apelidoValido(novo)) throw falha(400, 'Usuário inválido.');
      if (novo !== u.usuario && D().usuarios.some((x) => x.usuario === novo)) throw falha(409, `Já existe o usuário @${novo}.`);
      u.usuario = novo;
    }
    if (b.senha) {
      if (String(b.senha).length < 6) throw falha(400, 'A senha precisa de pelo menos 6 caracteres.');
      definirSenha(u, b.senha);
      for (const [k, s] of Object.entries(D().sessoes)) if (s.usuario_id === u.id) delete D().sessoes[k];
    }
    // Nunca deixa o Framyo sem nenhum admin ativo.
    // Papel: admin, editor ou marketing (marketing: só o calendário e a legenda dos posts).
    if (b.papel !== undefined) {
      if (!['admin', 'editor', 'marketing'].includes(b.papel)) throw falha(400, 'Papel inválido.');
      b.admin = b.papel === 'admin';
    }
    const tiraAdmin = (b.admin === false && u.admin) || (b.ativo === false && u.admin);
    if (tiraAdmin && admins().length <= 1) throw falha(400, 'Precisa sobrar pelo menos um administrador ativo.');
    if (b.admin !== undefined) u.admin = !!b.admin;
    if (b.papel !== undefined) u.marketing = b.papel === 'marketing';
    if (b.ativo !== undefined) {
      u.ativo = !!b.ativo;
      if (!u.ativo) for (const [k, s] of Object.entries(D().sessoes)) if (s.usuario_id === u.id) delete D().sessoes[k];
    }
    if (Array.isArray(b.projetos)) u.projetos = b.projetos.map(String).slice(0, 500);
    if (Array.isArray(b.abas)) u.abas = limpaAbas(b.abas);
    await loja.salvar();
    res.json({ usuario: usuarioPublico(u) });
  }));

  r.delete('/usuarios/:id', autenticar, soAdmin, envolve(async (req, res) => {
    const u = D().usuarios.find((x) => x.id === req.params.id);
    if (!u) throw falha(404, 'Usuário não encontrado.');
    if (u.admin && admins().length <= 1) throw falha(400, 'Precisa sobrar pelo menos um administrador ativo.');
    D().usuarios = D().usuarios.filter((x) => x.id !== u.id);
    for (const [k, v] of Object.entries(D().responsaveis || {})) if (v === u.id) delete D().responsaveis[k];
    for (const [k, s] of Object.entries(D().sessoes)) if (s.usuario_id === u.id) delete D().sessoes[k];
    await loja.salvar();
    res.json({ ok: true });
  }));

  r.put('/config', autenticar, soAdmin, envolve(async (req, res) => {
    const b = req.body || {};
    if (b.notificacoes !== undefined) {
      if (!['todos', 'atribuidos'].includes(b.notificacoes)) throw falha(400, 'Modo de notificação inválido.');
      D().config.notificacoes = b.notificacoes;
    }
    await loja.salvar();
    res.json({ config: D().config });
  }));

  // ── conectar a conta Frame.io (admin) ───────────────────────────────────────
  r.post('/frameio/iniciar', autenticar, soAdmin, envolve(async (req, res) => {
    if (!process.env.FRAMEIO_CLIENT_SECRET && !D().client_secret) {
      throw falha(409, 'Cadastre primeiro o Client Secret da Adobe (Admin > Frame.io).');
    }
    const estado = crypto.randomBytes(24).toString('hex');
    const limite = Date.now() - 15 * 60000;
    for (const [k, v] of Object.entries(D().oauth_estados)) if (Date.parse(v.criado_em) < limite) delete D().oauth_estados[k];
    D().oauth_estados[estado] = { criado_em: agora(), por: req.usuario.id };
    await loja.salvar();
    const q = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: RETORNO, scope: ESCOPOS,
                                    response_type: 'code', state: estado });
    res.json({ url: `${IMS}/authorize/v2?${q}` });
  }));

  r.put('/frameio/segredo', autenticar, soAdmin, envolve(async (req, res) => {
    const s = limpaTexto((req.body || {}).client_secret, 300);
    if (s.length < 10 || /\s/.test(s)) throw falha(400, 'Esse Client Secret não parece válido. Copie de novo do Adobe Developer Console.');
    if (s.toLowerCase() === CLIENT_ID.toLowerCase()) {
      throw falha(400, 'Isso é o Client ID, não o Client Secret. No Adobe Developer Console, clique em “Retrieve client secret” e copie o que aparecer.');
    }
    // Confere com a Adobe antes de guardar: com um código de login falso, um
    // secret errado volta "invalid_client"; o certo passa dessa checagem.
    const r = await fetch(`${IMS}/token/v3`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: CLIENT_ID, client_secret: s, code: 'framyo-conferencia' }),
    }).then((x) => x.json()).catch(() => null);
    if (r && r.error === 'invalid_client') {
      throw falha(400, 'A Adobe recusou este Client Secret. Confira se ele é do projeto do Framyo/FramePlus (Client ID ' + CLIENT_ID.slice(0, 6) +
        '…) e se foi copiado inteiro' + (s.startsWith('p8e-') ? '.' : ' — os da Adobe costumam começar com “p8e-”.'));
    }
    D().client_secret = s;
    await loja.salvar();
    res.json({ ok: true, segredo_cadastrado: true });
  }));

  function pagina(titulo, texto) {
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>FramePlus</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0a0b;color:#ececee;font:15px/1.5 Segoe UI,system-ui,sans-serif">
<main style="max-width:440px;padding:24px;text-align:center"><h1 style="font-size:22px;margin:0 0 10px">${esc(titulo)}</h1>
<p style="color:#9a9aa1;margin:0">${esc(texto)}</p></main></body></html>`;
  }

  r.get('/frameio/callback', envolve(async (req, res) => {
    const { code, state, error, error_description: desc } = req.query;
    const pendente = state && D().oauth_estados[state];
    if (error) return res.status(400).send(pagina('Não foi possível conectar', desc || String(error)));
    if (!code || !pendente) return res.status(400).send(pagina('Link expirado', 'Volte ao FramePlus e clique em “Conectar Frame.io” de novo.'));
    delete D().oauth_estados[state];
    try {
      const j = await fio.trocarToken({ grant_type: 'authorization_code', code: String(code) });
      D().frameio = { webhooks: (D().frameio && D().frameio.webhooks) || [] };
      fio.guardarTokens(j);
      const contas = await fio.tudo('/accounts');
      if (!contas.length) throw new Error('Esta conta Adobe não tem acesso a nenhuma conta Frame.io.');
      D().frameio.conta_id = contas[0].id;
      D().frameio.conta_nome = contas[0].display_name;
      D().frameio.conectado_em = agora();
      await loja.salvar();
      await registrarWebhooks();
      res.send(pagina('Frame.io conectado', `Conta “${contas[0].display_name}”. Pode fechar esta aba e voltar ao FramePlus.`));
    } catch (e) {
      console.error('[framyo] callback:', e.message);
      await loja.salvar();
      const msg = /client_secret/i.test(e.message)
        ? 'A Adobe recusou o Client Secret cadastrado. No FramePlus, abra Admin > Frame.io e troque pelo Client Secret certo.'
        : e.message;
      res.status(502).send(pagina('Não foi possível conectar', msg));
    }
  }));

  // Um aviso por área de trabalho, apontando para cá. O segredo de assinatura
  // só vem na criação, então os antigos do Framyo são refeitos.
  //
  // Ordem segura (incidente de 03/11/2026: o feed parou porque o Frame.io
  // passou a mandar avisos assinados com segredos que o servidor não tinha):
  // 1) cria TODOS os novos, gravando o segredo de cada um assim que nasce;
  // 2) só depois apaga os antigos. Os segredos antigos ainda valem por 15 min
  //    (avisos em trânsito). Se a criação falhar no meio, os antigos que ainda
  //    não foram substituídos continuam valendo e nada é apagado.
  const destinoWebhook = () => `${URL_PUBLICA}/api/framyo/webhook`;
  let registrando = null;
  function registrarWebhooks() {
    registrando = registrando || registrarWebhooksAgora().finally(() => { registrando = null; });
    return registrando;
  }
  async function registrarWebhooksAgora() {
    const conta = fio.conta();
    const destino = destinoWebhook();
    const f = D().frameio;
    const anteriores = (f.webhooks || []).slice();
    f.webhooks_antigos = (f.webhooks_antigos || []).filter((w) => w.ate > Date.now())
      .concat(anteriores.map((w) => Object.assign({}, w, { ate: Date.now() + 15 * 60000 })));
    const novos = [];
    const areas = await fio.tudo(`/accounts/${conta}/workspaces`);
    try {
      for (const ws of areas) {
        const j = await fio.api('POST', `/accounts/${conta}/workspaces/${ws.id}/webhooks`,
                                { data: { name: 'Framyo', url: destino, events: EVENTOS_WEBHOOK } });
        novos.push({ id: j.data.id, workspace_id: ws.id, secret: j.data.secret, criado_em: agora() });
        f.webhooks = novos.concat(anteriores.filter((w) => !novos.some((n) => n.workspace_id === w.workspace_id)));
        await loja.salvar();
      }
    } catch (e) {
      console.error('[framyo] registrar avisos do Frame.io:', e.message);
      throw e;
    }
    f.webhooks = novos;
    await loja.salvar();
    const ids = new Set(novos.map((w) => w.id));
    for (const ws of areas) {
      for (const w of await fio.tudo(`/accounts/${conta}/workspaces/${ws.id}/webhooks`).catch(() => [])) {
        if (w.url === destino && !ids.has(w.id)) await fio.api('DELETE', `/accounts/${conta}/webhooks/${w.id}`).catch(() => {});
      }
    }
    console.log(`[framyo] avisos do Frame.io registrados em ${novos.length} área(s) de trabalho`);
    return novos.length;
  }

  // ── vigia dos avisos do Frame.io ────────────────────────────────────────────
  // O feed de comentários só cresce pelo webhook. Se o Frame.io desativar o
  // aviso, se ele sumir ou se o segredo guardado não bater, o feed congela em
  // silêncio. O vigia confere a cada 10 min (e ao ligar): reativa, refaz e
  // então recupera os comentários perdidos direto do Frame.io.
  const saude = () => D().frameio && (D().frameio.saude || (D().frameio.saude = {}));
  const vigiaLigada = process.env.FRAMYO_VIGIA === '1'
    || (process.env.FRAMYO_VIGIA !== '0' && process.env.NODE_ENV === 'production' && !process.env.FRAMYO_TESTE_FRAMEIO);
  let vigiando = null, ultimaVigiaAssinatura = 0;   // por assinatura: no máximo 1 conserto a cada 10 min
  function vigiarWebhooks(motivo) {
    vigiando = vigiando || vigiarAgora(motivo).catch((e) => {
      console.error('[framyo] vigia dos avisos:', e.message);
      const s = saude(); if (s) { s.vigia_em = agora(); s.vigia_erro = e.message; }
      return { erro: e.message };
    }).finally(() => { vigiando = null; });
    return vigiando;
  }
  async function vigiarAgora(motivo) {
    await loja.pronto();
    const f = D().frameio;
    if (!f || !f.refresh_token || !f.conta_id) return { pulou: 'Frame.io não conectado' };
    const conta = fio.conta(), destino = destinoWebhook();
    const conhecidos = new Map((f.webhooks || []).map((w) => [w.id, w]));
    let refazer = motivo === 'assinatura' ? 'avisos com assinatura desconhecida' : null;
    const reativados = [];
    if (!refazer) {
      for (const ws of await fio.tudo(`/accounts/${conta}/workspaces`)) {
        const nossos = (await fio.tudo(`/accounts/${conta}/workspaces/${ws.id}/webhooks`)).filter((w) => w.url === destino);
        const bom = nossos.find((w) => conhecidos.has(w.id));
        if (!bom) { refazer = `área “${ws.name || ws.id}” sem aviso com segredo conhecido`; break; }
        if (!(bom.events || EVENTOS_WEBHOOK).includes('comment.created')) { refazer = 'aviso sem comment.created'; break; }
        if (bom.active === false) {
          await fio.api('PATCH', `/accounts/${conta}/webhooks/${bom.id}`, { data: { active: true } });
          reativados.push(ws.name || ws.id);
        }
      }
    }
    if (refazer) await registrarWebhooks();
    const s = saude();
    Object.assign(s, { vigia_em: agora(), vigia_erro: null, vigia_resultado: refazer ? `refeito: ${refazer}`
      : reativados.length ? `reativado: ${reativados.join(', ')}` : 'ok' });
    if (refazer || reativados.length) {
      console.warn('[framyo] avisos do Frame.io consertados:', s.vigia_resultado);
      s.consertado_em = agora();
    }
    // Recupera o que se perdeu: depois de um conserto ou na primeira vigia desta versão.
    let recuperados = null;
    if (refazer || reativados.length || !s.recuperacao_v1) {
      recuperados = await recuperarComentarios();
      s.recuperacao_v1 = agora();
    }
    await loja.salvar().catch(() => {});
    return { resultado: s.vigia_resultado, recuperados };
  }
  if (vigiaLigada) {
    setTimeout(() => vigiarWebhooks('inicio'), Number(process.env.FRAMYO_VIGIA_INICIO_MS) || 20000).unref();
    setInterval(() => vigiarWebhooks('periodica'), Number(process.env.FRAMYO_VIGIA_MS) || 10 * 60000).unref();
  }

  // Comentários feitos enquanto o aviso estava quebrado: o Frame.io não lista
  // comentários da conta toda, então confere os vídeos em que a equipe mexeu
  // (feed, envios, responsáveis) e as pastas/pilhas deles, por ordem de
  // atualização. Entram no feed marcados como recuperados (sem aviso na tela,
  // para não despejar dezenas de notificações antigas de uma vez).
  let recuperando = null;
  function recuperarComentarios(desdeIso) {
    recuperando = recuperando || recuperarAgora(desdeIso).finally(() => { recuperando = null; });
    return recuperando;
  }
  async function recuperarAgora(desdeIso) {
    const conta = fio.conta();
    const comentarios = D().eventos.filter((e) => e.tipo === 'comentario');
    const ultimo = comentarios.reduce((m, e) => Math.max(m, Date.parse(e.criado_em) || 0), 0);
    const desde = desdeIso ? Date.parse(desdeIso) : Math.max((ultimo || 0) - 3600e3, Date.now() - 45 * 864e5);
    const limite = Date.now() - 60 * 864e5;
    const arquivos = new Set(), pais = new Set();
    for (const e of comentarios.slice(-400)) {
      if ((Date.parse(e.criado_em) || 0) < limite) continue;
      if (e.arquivo_id) arquivos.add(e.arquivo_id);
      if (e.pai_id) pais.add(e.pai_id);
    }
    for (const x of D().envios.slice(0, 150)) {
      if (x.arquivo_id) arquivos.add(x.arquivo_id);
      if (x.pilha_id) pais.add(x.pilha_id);
    }
    for (const id of Object.keys(D().responsaveis || {})) pais.add(id);
    // Pastas e pilhas: os itens atualizados recentemente (novas versões, vídeos novos).
    // Ritmo: listagem de pastas aceita 100/min por usuário; comentários, bem mais.
    const ritmo = Number(process.env.FRAMYO_RECUPERAR_RITMO_MS ?? 700);
    const pausa = (ms) => (ms > 0 ? new Promise((ok) => setTimeout(ok, ms)) : null);
    const filhos = async (id) => {
      for (const tipo of ['folders', 'version_stacks']) {
        await pausa(ritmo);
        const j = await fio.api('GET', `/accounts/${conta}/${tipo}/${encodeURIComponent(id)}/children?sort=updated_at_desc&page_size=50`).catch(() => null);
        if (j) return j.data || [];
      }
      return [];
    };
    for (const id of [...pais].slice(0, 200)) {
      for (const x of await filhos(id)) {
        if ((Date.parse(x.updated_at) || 0) < desde) break;
        if (x.type === 'file') arquivos.add(x.id);
        else if (x.type === 'version_stack') for (const y of await filhos(x.id)) if (y.type === 'file') arquivos.add(y.id);
      }
    }
    const conhecidos = new Set(comentarios.map((e) => e.comentario_id));
    const achados = [];
    for (const id of [...arquivos].slice(0, 600)) {
      await pausa(ritmo / 3);
      const j = await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(id)}/comments?include=owner&sort=created_at_desc&page_size=50&timestamp_as_timecode=false`).catch(() => null);
      const novos = ((j && j.data) || []).filter((c) => (Date.parse(c.created_at) || 0) > desde && !conhecidos.has(c.id));
      if (!novos.length) continue;
      const arq = (await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(id)}?include=project`).catch(() => null) || {}).data;
      if (!arq) continue;
      if (novos.some((c) => !c.owner)) await nomearRevisores(conta, arq.id, novos, true).catch(() => {});
      const resp = responsavelDe(arq.id, arq.parent_id);
      for (const c of novos) {
        conhecidos.add(c.id);
        achados.push({
          tipo: 'comentario', comentario_id: c.id, criado_em: c.created_at || agora(), recuperado: true,
          texto: c.text || '', autor: autorDe(c),
          arquivo_id: arq.id, pai_id: arq.parent_id || null, arquivo_nome: arq.name, view_url: arq.view_url,
          projeto_id: arq.project_id, projeto_nome: (arq.project && arq.project.name) || '',
          timestamp: c.timestamp == null ? null : c.timestamp,
          responsavel_id: resp ? resp.id : null, responsavel: resp ? resp.usuario : null,
        });
      }
    }
    achados.sort((a, b) => Date.parse(a.criado_em) - Date.parse(b.criado_em));
    for (const e of achados) {
      if (D().eventos.some((x) => x.comentario_id === e.comentario_id)) continue;   // chegou pelo aviso enquanto isso
      D().seq += 1;
      D().eventos.push(Object.assign({ seq: D().seq }, e));
    }
    if (D().eventos.length > MAX_EVENTOS) D().eventos.splice(0, D().eventos.length - MAX_EVENTOS);
    const s = saude();
    if (s) Object.assign(s, { recuperado_em: agora(), recuperados: achados.length, recuperacao_arquivos: arquivos.size,
                              recuperacao_desde: new Date(desde).toISOString() });
    await loja.salvar();
    if (achados.length) console.log(`[framyo] ${achados.length} comentário(s) recuperado(s) do Frame.io`);
    return achados.length;
  }

  r.get('/frameio/saude', autenticar, soAdmin, (req, res) => {
    const f = D().frameio || {};
    const ultimo = D().eventos.filter((e) => e.tipo === 'comentario' && !e.recuperado).slice(-1)[0];
    res.json({ conectado: !!f.refresh_token, vigia_ligada: vigiaLigada,
               avisos: (f.webhooks || []).map((w) => ({ id: w.id, workspace_id: w.workspace_id, criado_em: w.criado_em || null })),
               ultimo_comentario_por_aviso: ultimo ? ultimo.criado_em : null, saude: f.saude || {} });
  });
  r.post('/frameio/vigiar', autenticar, soAdmin, envolve(async (req, res) => {
    res.json(await vigiarWebhooks('admin'));
  }));
  r.post('/frameio/recuperar', autenticar, soAdmin, envolve(async (req, res) => {
    const desde = req.body && req.body.desde ? String(req.body.desde) : null;
    if (desde && !Date.parse(desde)) throw falha(400, 'Data inválida em "desde".');
    res.json({ recuperados: await recuperarComentarios(desde) });
  }));

  r.post('/frameio/webhooks', autenticar, soAdmin, envolve(async (req, res) => {
    res.json({ areas_de_trabalho: await registrarWebhooks() });
  }));

  r.post('/frameio/desconectar', autenticar, soAdmin, envolve(async (req, res) => {
    const f = D().frameio;
    if (f && f.webhooks) {
      for (const w of f.webhooks) await fio.api('DELETE', `/accounts/${f.conta_id}/webhooks/${w.id}`).catch(() => {});
    }
    D().frameio = null;
    await loja.salvar();
    res.json({ ok: true });
  }));

  // ── avisos do Frame.io (webhook) ────────────────────────────────────────────
  function assinaturaConfere(req) {
    const ts = String(req.headers['x-frameio-request-timestamp'] || '');
    const assinatura = String(req.headers['x-frameio-signature'] || '');
    if (!ts || !assinatura || !req.corpoCru) return false;
    if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;   // aviso velho: pode ser replay
    const base = Buffer.concat([Buffer.from(`v0:${ts}:`), req.corpoCru]);
    const f = D().frameio || {};
    const segredos = (f.webhooks || []).concat((f.webhooks_antigos || []).filter((w) => w.ate > Date.now()));
    return segredos.some((w) => {
      if (!w.secret) return false;
      const esperado = 'v0=' + crypto.createHmac('sha256', w.secret).update(base).digest('hex');
      return esperado.length === assinatura.length && crypto.timingSafeEqual(Buffer.from(esperado), Buffer.from(assinatura));
    });
  }

  r.post('/webhook', envolve(async (req, res) => {
    const s = saude();
    if (!assinaturaConfere(req)) {
      // Avisos legítimos com segredo que não temos congelam o feed (o Frame.io
      // não repete 4xx). Três seguidos em 10 min: o vigia refaz os avisos.
      if (s && req.headers['x-frameio-signature']) {
        const agoraMs = Date.now();
        s.invalidos = (s.invalidos || []).filter((t) => agoraMs - t < 10 * 60000).concat(agoraMs).slice(-20);
        s.ultimo_invalido_em = agora();
        if (vigiaLigada && s.invalidos.length >= 3 && agoraMs - ultimaVigiaAssinatura > 10 * 60000) {
          s.invalidos = [];
          ultimaVigiaAssinatura = agoraMs;
          vigiarWebhooks('assinatura');
        }
      }
      return res.status(401).json({ erro: 'assinatura inválida' });
    }
    if (s) { s.ultimo_aviso_em = agora(); s.invalidos = []; }
    const b = req.body || {};
    await youtube.evento(b); // grava na fila antes do ACK; entrega repetida é idempotente
    res.json({ ok: true });
    if (b.type === 'comment.created') {
      registrarComentario(b).catch((e) => console.error('[framyo] comentário:', e.message));
    }
  }));

  // Quem comenta por link de revisão (cliente sem conta) vem sem dono.
  const autorDe = (c) => (c.owner && (c.owner.name || c.owner.email)) || c._nome || (c.owner ? 'Usuário do Frame.io' : 'Revisor externo');

  const vistos = new Set();                    // o Frame.io pode repetir um aviso
  async function registrarComentario(b) {
    const conta = (b.account && b.account.id) || fio.conta();
    const id = b.resource && b.resource.id;
    if (!id || vistos.has(id) || D().eventos.some((e) => e.comentario_id === id)) return;
    vistos.add(id);
    if (vistos.size > 5000) vistos.clear();
    let c, arq;
    try {
      c = (await fio.api('GET', `/accounts/${conta}/comments/${id}?include=owner`)).data;
      arq = (await fio.api('GET', `/accounts/${conta}/files/${c.file_id}?include=project`)).data;
      esquecerContagem(c.file_id);
    } catch (e) {
      vistos.delete(id);              // falha passageira: a recuperação ou um aviso repetido ainda podem trazê-lo
      throw e;
    }
    // O responsável pode estar no arquivo ou na pilha de versões em que ele está.
    const resp = responsavelDe(arq.id, arq.parent_id);
    // Cliente pelo link de revisão: o nome vem da atividade do link, que o
    // Frame.io registra alguns segundos (às vezes dezenas) depois do aviso. O
    // aviso na área de trabalho não muda depois de mostrado, então espera o
    // nome por até ~40 s (sai na hora em que o nome aparece).
    const esperas = [0, 1, 2, 3, 4].map((n) => n * ESPERA_NOME_MS);          // 0, 4, 8, 12, 16 s
    for (let i = 0; i < esperas.length && !c.owner && !c._nome; i++) {
      if (esperas[i]) await new Promise((ok) => setTimeout(ok, esperas[i]));
      await nomearRevisores(conta, arq.id, [c], true).catch(() => {});
    }
    D().seq += 1;
    D().eventos.push({
      seq: D().seq, tipo: 'comentario', comentario_id: id, criado_em: c.created_at || agora(),
      texto: c.text || '', autor: autorDe(c),
      arquivo_id: arq.id, pai_id: arq.parent_id || null, arquivo_nome: arq.name, view_url: arq.view_url,
      projeto_id: arq.project_id, projeto_nome: (arq.project && arq.project.name) || '',
      timestamp: c.timestamp == null ? null : c.timestamp,
      responsavel_id: resp ? resp.id : null, responsavel: resp ? resp.usuario : null,
    });
    if (D().eventos.length > MAX_EVENTOS) D().eventos.splice(0, D().eventos.length - MAX_EVENTOS);
    await loja.salvar();
  }

  // O programa pergunta a cada 5 s: "o que chegou depois do nº X?".
  // No modo "atribuidos", cada um recebe os comentários dos vídeos de que é
  // responsável; nos vídeos sem responsável, os dos projetos atribuídos a ele.
  r.get('/eventos', autenticar, envolve(async (req, res) => {
    const desde = Number(req.query.desde) || 0;
    const u = req.usuario;
    const filtra = D().config.notificacoes === 'atribuidos';
    const meus = new Set(u.projetos || []);
    const meu = (e) => (e.responsavel_id ? e.responsavel_id === u.id : meus.has(e.projeto_id));
    const eventos = u.marketing && !u.admin ? []         // marketing não recebe avisos de comentário
      : D().eventos.filter((e) => e.seq > desde && !e.recuperado && (!filtra || meu(e))).slice(-100);
    await nomearEventosAntigos(eventos);
    const pub = D().atualizacao && D().atualizacao.versao ? D().atualizacao : null;
    const forcar = u.forcar_atualizacao && pub && pub.versao && compararVersoes(pub.versao, u.versao) > 0 ? pub.versao : null;
    // versao: a última publicada — o programa pergunta a cada 3 s e avisa na hora.
    // chat: total de não lidas e o que chegou depois do nº que este programa já viu (?chat=N)
    const chatVisto = req.query.chat === undefined ? null : Number(req.query.chat) || 0;
    // posts: avisos de post aprovado, num canal à parte (programas antigos ignoram)
    const postsVisto = req.query.posts === undefined ? null : Number(req.query.posts) || 0;
    const taskyVisto = req.query.tasky === undefined ? null : Number(req.query.tasky) || 0;
    const taskyMovVisto = req.query.tasky_mov === undefined ? null : Number(req.query.tasky_mov) || 0;
    const youtubeVisto = req.query.youtube === undefined ? null : Number(req.query.youtube) || 0;
    // agora: a hora do servidor — o programa só mostra na tela o que é de agora (PC com hora errada não atrapalha).
    res.json({ seq: D().seq, agora: agora(), modo: D().config.notificacoes, eventos, atualizar: forcar,
               chat: chatApi ? chatApi.resumo(u, chatVisto) : null,
               posts: postsApi ? postsApi.avisosPara(u, postsVisto) : null,
               // Tasky desligado no painel de usuários: só o número atual, sem avisos
               // (ao ligar, a pessoa não recebe os antigos de uma vez).
               tasky: taskyApi ? taskyApi.avisosPara(u, taskyVisto === null || !temAba(u, 'tasky') ? Number.MAX_SAFE_INTEGER : taskyVisto) : null,
               tasky_mov: taskyApi ? taskyApi.movimentosPara(u, temAba(u, 'tasky') ? taskyMovVisto : null) : null,
               youtube: youtube.avisosPara(u, youtubeVisto),
               versao: pub && pub.versao ? { versao: pub.versao, notas: pub.notas || '', tamanho: pub.tamanho } : null });
  }));

  // Avisos guardados antes de o nome do revisor por link funcionar: tenta uma
  // vez para cada um (poucos por consulta, para não atrasar a resposta).
  async function nomearEventosAntigos(eventos) {
    // até 3 tentativas por aviso, com 30 s entre elas, lendo a atividade na hora
    const tentar = (e) => e.autor === 'Revisor externo' && (e.nome_tentativas || (e.nome_tentado ? 1 : 0)) < 3
      && (!e.nome_tentado_em || Date.now() - e.nome_tentado_em > 30000);
    const sem = eventos.filter(tentar).slice(-5);
    if (!sem.length) return;
    for (const e of sem) {
      e.nome_tentativas = (e.nome_tentativas || (e.nome_tentado ? 1 : 0)) + 1;
      e.nome_tentado_em = Date.now();
      const c = { created_at: e.criado_em, owner: null };
      await nomearRevisores(fio.conta(), e.arquivo_id, [c], true).catch(() => {});
      if (c._nome) e.autor = c._nome;
    }
    await loja.salvar().catch(() => {});
  }

  // ── navegação (projetos, pastas, arquivos) ──────────────────────────────────
  let cacheProjetos = { em: 0, lista: null };
  async function projetosVisiveis(u) {
    const conta = fio.conta();
    if (!cacheProjetos.lista || Date.now() - cacheProjetos.em > 60000) {
      cacheProjetos = { em: Date.now(), lista: await todosOsProjetos(conta) };
    }
    const lista = cacheProjetos.lista;
    // Quem não é admin e tem projetos atribuídos vê só os seus.
    if (!u.admin && (u.projetos || []).length) return lista.filter((p) => u.projetos.includes(p.id));
    return lista;
  }
  async function todosOsProjetos(conta) {
    const lista = [];
    for (const ws of await fio.tudo(`/accounts/${conta}/workspaces`)) {
      for (const p of await fio.tudo(`/accounts/${conta}/workspaces/${ws.id}/projects`)) {
        if (p.status !== 'inactive') lista.push({ id: p.id, nome: p.name, pasta_raiz: p.root_folder_id,
                                                  area: ws.name, area_id: ws.id, view_url: p.view_url });
      }
    }
    return lista;
  }

  r.get('/projetos', autenticar, envolve(async (req, res) => {
    res.json({ projetos: await projetosVisiveis(req.usuario) });
  }));

  // Miniatura (URL assinada, vence em algumas horas): do arquivo ou, numa
  // pilha de versões, da versão mais recente.
  const miniatura = (x) => {
    const t = x && x.media_links && x.media_links.thumbnail;
    return t ? t.url || t.download_url || t.inline_url || null : null;
  };
  const item = (x) => ({
    // Numa pilha de versões o nome que vale é o da versão atual: o nome da pilha
    // no Frame.io fica parado no de quando ela foi criada/aumentada e não volta
    // quando uma versão é apagada (aparecia "V6" com a pilha indo só até a V4).
    id: x.id, tipo: x.type, nome: (x.type === 'version_stack' && x.head_version && x.head_version.name) || x.name,
    nome_pilha: x.type === 'version_stack' ? x.name : undefined,
    pai: x.parent_id, projeto_id: x.project_id, view_url: x.view_url,
    atualizado_em: x.updated_at, tamanho: x.file_size, media_type: x.media_type, status: x.status,
    // data em que o vídeo foi gerado/enviado (numa pilha, a da versão atual)
    criado_em: (x.head_version && x.head_version.created_at) || x.created_at || null,
    versao_atual: x.head_version ? { id: x.head_version.id, nome: x.head_version.name } : undefined,
    miniatura: miniatura(x) || miniatura(x.head_version),
    responsavel: responsavelDe(x.id),
  });

  r.get('/pastas/:id', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const itens = await fio.tudo(`/accounts/${conta}/folders/${encodeURIComponent(req.params.id)}/children?include=media_links.thumbnail`);
    res.json({ itens: itens.map(item) });
  }));

  // Detalhe de um vídeo: metadados (a resolução vem daí quando o Frame.io a
  // informa) e o link do original, para o programa medir se precisar.
  r.get('/arquivos/:id', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    let alvo = req.params.id;
    const tipo = String(req.query.tipo || 'file');
    let pilha = null;
    if (tipo === 'version_stack') {
      pilha = (await fio.api('GET', `/accounts/${conta}/version_stacks/${encodeURIComponent(alvo)}`)).data;
      alvo = pilha.head_version && pilha.head_version.id;
      if (!alvo) throw falha(404, 'A pilha de versões está vazia.');
    }
    const a = (await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(alvo)}?include=metadata,media_links.original`)).data;
    const versoes = pilha ? (await fio.tudo(`/accounts/${conta}/version_stacks/${pilha.id}/children`)).length : 1;
    const meta = {};
    for (const m of a.metadata || []) meta[m.field_definition_name] = m.value;
    res.json({
      arquivo: item(a), pilha_id: pilha ? pilha.id : null, versoes, metadados: meta,
      responsavel: responsavelDe(pilha ? pilha.id : a.id),
      original: a.media_links && a.media_links.original ? a.media_links.original.download_url : null,
    });
  }));

  // ── busca, player, versões e comentários ────────────────────────────────────
  const semAcento = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  // Busca no projeto inteiro (subpastas, vídeos e pilhas). A busca do Frame.io
  // é da conta toda; o filtro pelo projeto é feito aqui.
  r.get('/busca', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const q = limpaTexto(req.query.q, 200);
    const projeto = String(req.query.projeto_id || '');
    if (q.length < 2) return res.json({ itens: [] });
    // Sem projeto: a conta toda, só nos projetos que este usuário enxerga.
    const visiveis = await projetosVisiveis(req.usuario);
    const nomes = new Map(visiveis.map((x) => [x.id, x]));
    const buscar = async (termo, paginas, filtro) => {
      const achados = [];
      let proximo = `/accounts/${conta}/search?page_size=100`;
      for (let i = 0; proximo && i < paginas && achados.length < 200; i++) {
        const j = await fio.api('POST', proximo, { query: termo, engine: 'lexical',
          filters: { projects: !projeto, folders: true, files_and_version_stacks: true } });
        for (const x of j.data || []) {
          const a = x.result;
          if (!a || (filtro && !filtro(a.name))) continue;
          if (x.type === 'project_result') {
            if (!projeto && nomes.has(a.id)) achados.push(Object.assign({}, nomes.get(a.id), { tipo: 'projeto' }));
            continue;
          }
          if (projeto ? a.project_id !== projeto : !nomes.has(a.project_id)) continue;
          achados.push(Object.assign(item(a), { projeto_nome: (nomes.get(a.project_id) || {}).nome || '' }));
        }
        proximo = j.links && j.links.next ? j.links.next.replace(/^\/v4/, '') : null;
      }
      return achados;
    };
    let achados = await buscar(q, 5);
    // A busca do Frame.io diferencia acento ("galicia" não acha "GALÍCIA"), mas
    // aceita começo de palavra ("gal" acha). Sem nada achado e sem acento no
    // termo: encurta a palavra maior até achar, e filtra aqui ignorando acento.
    if (!achados.length && !/[^\x00-\x7f]/.test(q)) {
      const partes = semAcento(q).split(/\s+/).filter(Boolean);
      const maior = partes.reduce((a, b) => (b.length > a.length ? b : a), '');
      const casa = (nome) => { const n = semAcento(nome); return partes.every((p) => n.includes(p)); };
      for (let n = maior.length - 1; n >= 3 && !achados.length; n--) {
        achados = await buscar(partes.map((p) => (p === maior ? p.slice(0, n) : p)).join(' '), 2, casa);
      }
    }
    res.json({ itens: achados });
  }));

  // Links processados para tocar: melhor qualidade por padrão, com opção leve.
  // O original continua separado (pode usar codec não suportado no player).
  // Os metadados permitem posicionar o vídeo no quadro de um comentário.
  r.get('/midia/:id', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const a = (await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(req.params.id)}` +
      '?include=metadata,media_links.efficient,media_links.high_quality,media_links.video_h264_180,media_links.original')).data;
    const ml = a.media_links || {};
    const link = (m) => m && (m.url || m.inline_url || m.download_url);
    const meta = {};
    for (const m of a.metadata || []) meta[m.field_definition_name] = m.value;
    const qualidades = [
      { id: 'alta', nome: 'Melhor disponível', url: link(ml.high_quality) },
      { id: 'leve', nome: 'Leve', url: link(ml.efficient) },
      { id: 'previa', nome: 'Prévia 180p', url: link(ml.video_h264_180) },
    ].filter((q, i, lista) => q.url && !lista.slice(0, i).some((anterior) => anterior.url === q.url));
    res.json({
      arquivo: item(a), metadados: meta, qualidades,
      qualidade: qualidades[0] ? qualidades[0].id : null,
      video: qualidades[0] ? qualidades[0].url : null,
      original: link(ml.original) || null,
    });
  }));

  // Versões de uma pilha, da mais antiga (v1) para a mais nova.
  // v1, v2… pela data de envio; se a pilha foi reordenada pelo FramePlus, pela ordem escolhida
  // (vídeo que entrou depois vai para o fim, como versão mais nova).
  function ordenarVersoes(pilha, arquivos) {
    const porData = arquivos.slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const ordem = (D().ordem_pilhas || {})[pilha];
    if (!ordem) return porData;
    const pos = new Map(ordem.map((x, i) => [x, i]));
    return porData.map((x, i) => [x, pos.has(x.id) ? pos.get(x.id) : ordem.length + i]).sort((a, b) => a[1] - b[1]).map((p) => p[0]);
  }
  r.get('/versoes/:id', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const lista = await fio.tudo(`/accounts/${conta}/version_stacks/${encodeURIComponent(req.params.id)}/children?include=media_links.thumbnail,creator`);
    const versoes = ordenarVersoes(req.params.id, lista.filter((x) => x.type === 'file'))
      .map((x, i) => Object.assign(item(x), { numero: i + 1, criado_em: x.created_at,
                                              criador: x.creator ? x.creator.name || x.creator.email : null }));
    res.json({ versoes });
  }));

  // Quem comenta por link de revisão (cliente sem conta) vem sem "owner" no
  // comentário. O nome está na atividade do link ("comment_created", com nome
  // e e-mail), sem dizer qual comentário: cruza pelo vídeo e pelo horário.
  // Um projeto pode ter dezenas de links: lê primeiro os vistos por último e
  // pula os que ninguém abriu desde antes do comentário.
  const cacheLinks = new Map();                  // projeto -> { em, lista }
  const cacheAtividade = new Map();              // link -> { em, lista }
  async function atividadeDeComentarios(conta, projeto, desde, fresco) {
    let s = cacheLinks.get(projeto);
    if (!s || fresco || Date.now() - s.em > 3 * 60000) {
      s = { em: Date.now(), lista: await fio.tudo(`/accounts/${conta}/projects/${projeto}/shares`).catch(() => []) };
      cacheLinks.set(projeto, s);
    }
    const visto = (sh) => Date.parse(sh.last_viewed_at || '') || 0;
    // "Última visualização" do link nem sempre é atualizada na hora do
    // comentário: aceita links vistos até 3 dias antes. Na busca na hora (aviso,
    // que tenta várias vezes), só os 15 mais recentes — o Frame.io limita pedidos.
    const links = s.lista.filter((sh) => !visto(sh) || visto(sh) >= desde - 3 * 864e5)
      .sort((a, b) => visto(b) - visto(a)).slice(0, fresco ? 15 : 40);
    const lista = [];
    for (const sh of links) {
      let c = cacheAtividade.get(sh.id);
      if (!c || fresco || Date.now() - c.em > 3 * 60000) {
        const at = await fio.tudo(`/accounts/${conta}/shares/${sh.id}/activities?include=user`).catch(() => []);
        c = { em: Date.now(), lista: at.filter((a) => a.type === 'comment_created' && a.user && (a.user.name || a.user.email))
          .map((a) => ({ asset: a.asset_id, em: Date.parse(a.inserted_at), nome: a.user.name || a.user.email })) };
        cacheAtividade.set(sh.id, c);
      }
      lista.push(...c.lista);
    }
    return lista;
  }
  async function nomearRevisores(conta, arquivo, comentarios, fresco) {
    const sem = comentarios.filter((c) => !c.owner);
    if (!sem.length) return;
    let a;
    try { a = (await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(arquivo)}`)).data; } catch { return; }
    const alvos = new Set([a.id, a.parent_id]);
    const desde = Math.min(...sem.map((c) => Date.parse(c.created_at) || Date.now()));
    const atividade = (await atividadeDeComentarios(conta, a.project_id, desde, fresco)).filter((x) => alvos.has(x.asset));
    const usados = new Set();
    for (const c of sem) {
      const t = Date.parse(c.created_at);
      let melhor = null;
      for (const [i, x] of atividade.entries()) {
        const d = Math.abs(x.em - t);
        if (!usados.has(i) && d < 120000 && (!melhor || d < melhor.d)) melhor = { i, d, nome: x.nome };
      }
      if (melhor) { usados.add(melhor.i); c._nome = melhor.nome; }
    }
    // O Frame.io não registra cada comentário seguido da mesma pessoa: sem
    // atividade no horário, vale quem comentou por último neste vídeo pelo
    // link, nos 30 minutos antes.
    for (const c of sem) {
      if (c._nome) continue;
      const t = Date.parse(c.created_at);
      const antes = atividade.filter((x) => x.em <= t && t - x.em < 30 * 60000).sort((a, b) => b.em - a.em)[0];
      if (antes) c._nome = antes.nome;
    }
  }

  // Todos os comentários de um vídeo (os antigos também), na ordem do vídeo,
  // com as respostas de cada um.
  r.get('/comentarios/:id', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const lista = await fio.tudo(`/accounts/${conta}/files/${encodeURIComponent(req.params.id)}/comments?include=owner,replies&timestamp_as_timecode=false`);
    const todos = lista.concat(...lista.map((c) => c.replies || []));
    await nomearRevisores(conta, req.params.id, todos).catch((e) => console.error('[framyo] nomes:', e.message));
    const comentarios = lista.map((c) => ({
      id: c.id, texto: c.text || '', criado_em: c.created_at,
      autor: autorDe(c),
      avatar: c.owner && c.owner.avatar_url || null,
      quadro: typeof c.timestamp === 'number' ? c.timestamp : null,
      duracao: c.duration || null, concluido: !!c.completed_at,
      // A anotação é o desenho vetorial feito sobre o quadro no Frame.io.
      // O desktop interpreta a geometria normalizada e a sobrepõe ao player.
      anotacao: typeof c.annotation === 'string' ? c.annotation : null,
      ancora: c.anchor && typeof c.anchor === 'object' ? { x: c.anchor.x, y: c.anchor.y } : null,
      respostas: (c.replies || []).map((x) => ({ id: x.id, texto: x.text || '', autor: autorDe(x), criado_em: x.created_at })),
    })).sort((a, b) => (a.quadro ?? 1e12) - (b.quadro ?? 1e12) || String(a.criado_em).localeCompare(String(b.criado_em)));
    res.json({ comentarios });
  }));

  // Quantos comentários cada vídeo tem (abertos e no total), para o selo do
  // cartão. A tela manda os ids dos vídeos visíveis; cada contagem fica 3 min
  // guardada e cai na hora quando chega um comentário novo (webhook) ou um é
  // concluído pelo FramePlus. No máximo 4 pedidos ao Frame.io ao mesmo tempo.
  const contagens = new Map();             // id do arquivo -> { em, abertos, total }
  const CONTAGEM_MS = 3 * 60 * 1000;
  function esquecerContagem(id) { if (id) contagens.delete(String(id)); else contagens.clear(); }
  r.post('/comentarios/contagem', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const ids = [...new Set(((req.body || {}).ids || []).map(String).filter((x) => /^[\w-]{1,64}$/.test(x)))].slice(0, 80);
    const agoraMs = Date.now(), saida = {};
    const falta = ids.filter((id) => { const c = contagens.get(id); if (c && agoraMs - c.em < CONTAGEM_MS) { saida[id] = { abertos: c.abertos, total: c.total }; return false; } return true; });
    let k = 0;
    const trabalhar = async () => {
      while (k < falta.length) {
        const id = falta[k++];
        try {
          const lista = await fio.tudo(`/accounts/${conta}/files/${encodeURIComponent(id)}/comments`);
          const c = { em: Date.now(), abertos: lista.filter((x) => !x.completed_at).length, total: lista.length };
          contagens.set(id, c);
          saida[id] = { abertos: c.abertos, total: c.total };
        } catch (e) { /* sem contagem para este: o cartão fica sem selo */ }
      }
    };
    await Promise.all([1, 2, 3, 4].map(trabalhar));
    if (contagens.size > 5000) contagens.clear();
    res.json({ contagem: saida });
  }));

  // Nome e pai de uma pasta (para abrir um resultado de busca no lugar certo).
  // Marcar / desmarcar um comentário como concluído (vale no Frame.io também).
  r.put('/comentarios/:id/concluido', autenticar, envolve(async (req, res) => {
    const concluido = !!(req.body || {}).concluido;
    const path = `/accounts/${fio.conta()}/comments/${encodeURIComponent(req.params.id)}`;
    let c;
    try { c = (await fio.api('PATCH', path, { data: { completed: concluido } })).data || {}; }
    catch (ex) {
      // Certos links criados no Frame.io ultrapassam o limite do texto por
      // espaços finais. Corrigir apenas o intervalo inválido; nunca o conteúdo.
      const m = /End index: (\d+) is outside the bounds of the text\. Max index: (\d+)/i.exec(ex.message || '');
      if (![400, 422].includes(ex.status) || !m) throw ex;
      const original = (await fio.api('GET', path)).data;
      const max = Number(m[2]);
      if (!original || typeof original.text !== 'string' || !Array.isArray(original.links) ||
          !original.links.some(l => l.end_index > max)) throw ex;
      const links = original.links.map(l => {
        if (!Number.isInteger(l.start_index) || !Number.isInteger(l.end_index) || l.start_index < 0 || l.start_index >= max) throw ex;
        return { start_index: l.start_index, end_index: Math.min(l.end_index, max), url: l.url };
      });
      c = (await fio.api('PATCH', path, { data: { completed: concluido, text: original.text, links } })).data || {};
    }
    esquecerContagem(c.file_id);
    res.json({ id: req.params.id, concluido: c.completed_at !== undefined ? !!c.completed_at : concluido });
  }));

  // O "pai" de um vídeo pode ser uma pilha de versões: aí vem tipo "version_stack".
  r.get('/pastas/:id/info', autenticar, envolve(async (req, res) => {
    const id = encodeURIComponent(req.params.id);
    let f, tipo = 'folder';
    try { f = (await fio.api('GET', `/accounts/${fio.conta()}/folders/${id}`)).data; } catch (e) {
      if (e.status !== 404 && e.status !== 422 && e.status !== 400) throw e;
      f = (await fio.api('GET', `/accounts/${fio.conta()}/version_stacks/${id}`)).data;
      tipo = 'version_stack';
    }
    res.json({ id: f.id, nome: f.name, pai: f.parent_id, projeto_id: f.project_id, tipo });
  }));

  r.post('/pastas/:id/subpastas', autenticar, envolve(async (req, res) => {
    const nome = limpaTexto((req.body || {}).nome, 255);
    if (!nome) throw falha(400, 'Dê um nome para a pasta.');
    const f = (await fio.api('POST', `/accounts/${fio.conta()}/folders/${encodeURIComponent(req.params.id)}/folders`,
                             { data: { name: nome } })).data;
    res.json({ pasta: item(Object.assign({ type: 'folder' }, f)) });
  }));

  // Arrastar um item para dentro de uma pasta.
  r.post('/mover', autenticar, envolve(async (req, res) => {
    const { id, tipo, destino } = req.body || {};
    const rota = { file: 'files', folder: 'folders', version_stack: 'version_stacks' }[tipo];
    if (!id || !rota || !destino) throw falha(400, 'Faltam o item, o tipo ou a pasta de destino.');
    if (id === destino) throw falha(400, 'Uma pasta não entra nela mesma.');
    await fio.api('PATCH', `/accounts/${fio.conta()}/${rota}/${encodeURIComponent(id)}/move`, { data: { parent_id: destino } });
    res.json({ ok: true });
  }));

  // Renomear um vídeo, arquivo ou pasta: o nome muda no próprio Frame.io.
  // Numa pilha de versões o nome que aparece é o da versão atual (ver item()),
  // então é ela que recebe o nome novo.
  r.put('/arquivos/:id/nome', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const nome = limpaTexto((req.body || {}).nome, 255);
    if (!nome) throw falha(400, 'Dê um nome.');
    const tipo = String((req.body || {}).tipo || 'file');
    let id = req.params.id;
    if (tipo === 'version_stack') {
      const pilha = (await fio.api('GET', `/accounts/${conta}/version_stacks/${encodeURIComponent(id)}`)).data;
      id = pilha.head_version && pilha.head_version.id;
      if (!id) throw falha(404, 'A pilha de versões está vazia.');
    }
    const rota = tipo === 'folder' ? 'folders' : 'files';
    const f = (await fio.api('PATCH', `/accounts/${conta}/${rota}/${encodeURIComponent(id)}`, { data: { name: nome } })).data;
    const novo = (f && f.name) || nome;
    // os avisos já guardados passam a mostrar o nome novo
    let mudou = false;
    for (const e of D().eventos) if (e.arquivo_id === id && e.arquivo_nome !== novo) { e.arquivo_nome = novo; mudou = true; }
    if (mudou) await loja.salvar().catch(() => {});
    if (tipo !== "folder") await youtube.mudou(id);
    res.json({ id: req.params.id, arquivo_id: id, nome: novo });
  }));

  // Arrastar um vídeo para cima de outro: vira versão nova dele.
  r.post('/empilhar', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const { arquivo_id: novo, sobre_id: base, tipo_sobre: tipo } = req.body || {};
    if (!novo || !base || novo === base) throw falha(400, 'Escolha dois vídeos diferentes.');
    let pilha;
    if (tipo === 'version_stack') {
      await fio.api('PATCH', `/accounts/${conta}/files/${encodeURIComponent(novo)}/move`, { data: { parent_id: base } });
      pilha = base;
    } else {
      const orig = (await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(base)}`)).data;
      const p = await fio.api('POST', `/accounts/${conta}/folders/${orig.parent_id}/version_stacks`,
                              { data: { file_ids: [base, novo] } });
      pilha = p.data && p.data.id;
      if (pilha) await levarLinksParaPilha(orig.project_id, base, pilha).catch((e) => console.error('[framyo] links → pilha:', e.message));
      if (pilha && D().responsaveis[base]) {
        D().responsaveis[pilha] = D().responsaveis[base];
        delete D().responsaveis[base];
        await loja.salvar();
      }
    }
    await youtube.mudou(novo);
    res.json({ pilha_id: pilha });
  }));

  // ── pilhas de versões: tirar e apagar versões ───────────────────────────────
  // Tirar da pilha = mover o vídeo para a pasta onde a pilha está.
  r.post('/pilhas/:id/tirar', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const arquivo = String((req.body || {}).arquivo_id || '');
    if (!arquivo) throw falha(400, 'Qual vídeo sai da pilha?');
    const pilha = (await fio.api('GET', `/accounts/${conta}/version_stacks/${encodeURIComponent(req.params.id)}`)).data;
    await fio.api('PATCH', `/accounts/${conta}/files/${encodeURIComponent(arquivo)}/move`, { data: { parent_id: pilha.parent_id } });
    res.json({ ok: true, pasta_id: pilha.parent_id });
  }));

  // Apagar UMA versão no Frame.io. Só admin. Nunca manda DELETE num arquivo que
  // ainda está numa pilha (o Frame.io pode levar a pilha inteira e o item dos
  // links de revisão): tira da pilha, confere e só então apaga — ver framyo-apagar.js.
  // Vale também para programas antigos, que não mandam ?pilha=.
  r.delete('/arquivos/:id', autenticar, soAdmin, envolve(async (req, res) => {
    const pilha = req.query && req.query.pilha ? String(req.query.pilha) : null;
    const id = String(req.params.id);
    const antes = await fio.api('GET', `/accounts/${fio.conta()}/files/${encodeURIComponent(id)}`).then((j) => j.data).catch(() => null);
    const r2 = await apagarVersao({ api: fio.api, tudo: fio.tudo, conta: fio.conta(), id, pilhaEsperada: pilha });
    if (antes) await registrarApagado(req, { id, tipo: 'file', nome: antes.name, pai: r2.pasta_id || antes.parent_id, projeto_id: antes.project_id,
                                            detalhe: r2.pilha_id ? 'Versão tirada de uma pilha' : 'Vídeo/arquivo' });
    res.json(r2);
  }));

  // ── apagados pelo FramePlus: lista e restaurar ─────────────────────────────
  // O Frame.io guarda o que foi apagado por um tempo ("Recentemente apagados").
  // A API V4 restaura (PATCH …/restore, ainda "experimental"), mas não lista o
  // que foi apagado; por isso o servidor anota o que sai pelo FramePlus.
  const APAGADOS_DIAS = 30;
  async function registrarApagado(req, x) {
    const lista = D().apagados || (D().apagados = []);
    const limite = Date.now() - APAGADOS_DIAS * 864e5;
    let nomePai = null;
    if (x.pai) nomePai = await fio.api('GET', `/accounts/${fio.conta()}/folders/${encodeURIComponent(x.pai)}`).then((j) => j.data && j.data.name).catch(() => null);
    lista.unshift({ id: x.id, tipo: x.tipo, nome: x.nome || '', pai: x.pai || null, pai_nome: nomePai, projeto_id: x.projeto_id || null,
                    detalhe: x.detalhe || '', por: req.usuario && (req.usuario.nome || req.usuario.usuario) || '', em: agora(), restaurado_em: null });
    D().apagados = lista.filter((a) => Date.parse(a.em) > limite).slice(0, 300);
    await loja.salvar().catch((e) => console.error('[framyo] apagados:', e.message));
  }
  r.get('/apagados', autenticar, soAdmin, envolve(async (req, res) => {
    const projeto = req.query && req.query.projeto ? String(req.query.projeto) : null;
    const limite = Date.now() - APAGADOS_DIAS * 864e5;
    res.json({ apagados: (D().apagados || []).filter((a) => Date.parse(a.em) > limite && (!projeto || a.projeto_id === projeto)) });
  }));
  r.post('/apagados/:id/restaurar', autenticar, soAdmin, envolve(async (req, res) => {
    const a = (D().apagados || []).find((x) => x.id === String(req.params.id));
    if (!a) throw falha(404, 'Esse item não está na lista de apagados pelo FramePlus.');
    if (a.restaurado_em) throw falha(409, 'Esse item já foi restaurado.');
    const rota = { folder: 'folders', file: 'files', version_stack: 'version_stacks' }[a.tipo];
    if (!rota) throw falha(400, 'Tipo de item desconhecido.');
    let volta;
    try {
      volta = (await fio.api('PATCH', `/accounts/${fio.conta()}/${rota}/${encodeURIComponent(a.id)}/restore`, null, 0,
                             { 'api-version': 'experimental' })).data || {};
    } catch (e) {
      if (e.status === 404) throw falha(404, 'O Frame.io não achou mais esse item (pode ter passado do prazo de recuperação ou já ter sido restaurado lá).');
      throw e;
    }
    a.restaurado_em = agora();
    a.restaurado_por = req.usuario && (req.usuario.nome || req.usuario.usuario) || '';
    await loja.salvar().catch(() => {});
    res.json({ ok: true, item: a, pai: volta.parent_id || a.pai, projeto_id: volta.project_id || a.projeto_id });
  }));

  // Apagar uma pasta inteira (lixeira no cartão da pasta). Só admin. Primeiro a
  // tela pede o resumo do que tem dentro; no DELETE manda o total que mostrou e,
  // se a pasta mudou nesse meio-tempo, nada é apagado. A raiz de um projeto nunca.
  const raizesDosProjetos = async () => (await projetosVisiveis({ admin: true })).map((p) => p.pasta_raiz).filter(Boolean);
  r.get('/pastas/:id/resumo', autenticar, soAdmin, envolve(async (req, res) => {
    res.json(await resumoPasta({ api: fio.api, tudo: fio.tudo, conta: fio.conta(), id: String(req.params.id), raizes: await raizesDosProjetos() }));
  }));
  r.delete('/pastas/:id', autenticar, soAdmin, envolve(async (req, res) => {
    const esperado = req.query && req.query.total !== undefined ? String(req.query.total) : null;
    const r2 = await apagarPasta({ api: fio.api, tudo: fio.tudo, conta: fio.conta(), id: String(req.params.id),
                                   raizes: await raizesDosProjetos(), esperado });
    await registrarApagado(req, { id: r2.pasta_id, tipo: 'folder', nome: r2.nome, pai: r2.pai, projeto_id: r2.projeto_id,
                                  detalhe: r2.apagados ? `Pasta com ${r2.apagados} item(ns) dentro` : 'Pasta vazia' });
    res.json(r2);
  }));

  // ── links de revisão (shares) ───────────────────────────────────────────────
  const rota_projeto = (req) => (req.baseUrl !== undefined && /\/projetos\//.test(req.originalUrl || '') ? String(req.params.id) : null);
  const link = (s) => ({
    id: s.id, nome: s.name || '', url: s.short_url || null, ativo: s.enabled !== false, acesso: s.access || 'public',
    senha: !!s.passphrase, expira_em: s.expiration || null, comentarios: s.commenting_enabled !== false,
    downloads: !!s.downloading_enabled, criado_em: s.created_at || null, visto_em: s.last_viewed_at || null,
    descricao: s.description || '',
  });
  // O que a tela manda → os campos do Frame.io (só os que vieram).
  function camposDoLink(b, criando) {
    const d = {};
    if (b.nome !== undefined) { const n = limpaTexto(b.nome, 175); if (!n) throw falha(400, 'Dê um nome para o link.'); d.name = n; }
    if (b.acesso !== undefined) { if (!['public', 'secure'].includes(b.acesso)) throw falha(400, 'Acesso inválido.'); d.access = b.acesso; }
    if (b.ativo !== undefined) d.enabled = !!b.ativo;
    if (b.comentarios !== undefined) d.commenting_enabled = !!b.comentarios;
    if (b.downloads !== undefined) d.downloading_enabled = !!b.downloads;
    if (b.senha !== undefined) d.passphrase = limpaTexto(b.senha, 255) || null;
    if (b.expira_em !== undefined) {
      if (b.expira_em && isNaN(Date.parse(b.expira_em))) throw falha(400, 'Data de expiração inválida.');
      d.expiration = b.expira_em ? new Date(b.expira_em).toISOString() : null;
    }
    if (b.descricao !== undefined) d.description = limpaTexto(b.descricao, 1000);
    if (criando) {
      if (!d.name) throw falha(400, 'Dê um nome para o link.');
      d.type = 'asset';
      d.access = d.access || 'public';
      const ids = Array.isArray(b.itens) ? b.itens.map(String).filter(Boolean).slice(0, 100) : [];
      if (ids.length) d.asset_ids = ids;
    }
    return d;
  }

  r.get('/projetos/:id/links', autenticar, envolve(async (req, res) => {
    const lista = await fio.tudo(`/accounts/${fio.conta()}/projects/${encodeURIComponent(req.params.id)}/shares`);
    res.json({ links: lista.map(link).sort((a, b) => String(b.criado_em).localeCompare(String(a.criado_em))) });
  }));

  r.get('/links/:id', autenticar, envolve(async (req, res) => {
    const conta = fio.conta(), id = encodeURIComponent(req.params.id);
    const [s, itens, revisores] = await Promise.all([
      fio.api('GET', `/accounts/${conta}/shares/${id}`).then((j) => j.data),
      fio.tudo(`/accounts/${conta}/shares/${id}/assets?include=media_links.thumbnail`).catch(() => []),
      fio.tudo(`/accounts/${conta}/shares/${id}/reviewers`).catch(() => []),
    ]);
    res.json({ link: link(s), itens: itens.map(item),
               revisores: revisores.map((u) => ({ id: u.id || null, nome: u.name || '', email: u.email })) });
  }));

  r.post('/projetos/:id/links', autenticar, envolve(async (req, res) => {
    esquecerLinks(rota_projeto(req));
    const s = (await fio.api('POST', `/accounts/${fio.conta()}/projects/${encodeURIComponent(req.params.id)}/shares`,
                             { data: camposDoLink(req.body || {}, true) })).data;
    res.json({ link: link(s) });
  }));

  r.put('/links/:id', autenticar, envolve(async (req, res) => {
    esquecerLinks(rota_projeto(req));
    const d = camposDoLink(req.body || {}, false);
    if (!Object.keys(d).length) throw falha(400, 'Nada para mudar.');
    const s = (await fio.api('PATCH', `/accounts/${fio.conta()}/shares/${encodeURIComponent(req.params.id)}`, { data: d })).data;
    res.json({ link: link(s) });
  }));

  r.delete('/links/:id', autenticar, envolve(async (req, res) => {
    esquecerLinks(rota_projeto(req));
    await fio.api('DELETE', `/accounts/${fio.conta()}/shares/${encodeURIComponent(req.params.id)}`);
    res.json({ ok: true });
  }));

  r.post('/links/:id/itens', autenticar, envolve(async (req, res) => {
    esquecerLinks(rota_projeto(req));
    const ids = [].concat((req.body || {}).itens || []).map(String).filter(Boolean).slice(0, 50);
    if (!ids.length) throw falha(400, 'Escolha o que entra no link.');
    for (const a of ids) {
      await fio.api('POST', `/accounts/${fio.conta()}/shares/${encodeURIComponent(req.params.id)}/assets`, { data: { asset_id: a } });
    }
    res.json({ ok: true, adicionados: ids.length });
  }));

  r.delete('/links/:id/itens/:item', autenticar, envolve(async (req, res) => {
    esquecerLinks(rota_projeto(req));
    await fio.api('DELETE', `/accounts/${fio.conta()}/shares/${encodeURIComponent(req.params.id)}/assets/${encodeURIComponent(req.params.item)}`);
    res.json({ ok: true });
  }));

  const emailValido = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
  r.post('/links/:id/revisores', autenticar, envolve(async (req, res) => {
    const b = req.body || {};
    const emails = [].concat(b.emails || []).map((e) => limpaTexto(e, 200).toLowerCase()).filter(Boolean);
    if (!emails.length || emails.some((e) => !emailValido(e))) throw falha(400, 'Informe e-mails válidos.');
    await fio.api('POST', `/accounts/${fio.conta()}/shares/${encodeURIComponent(req.params.id)}/reviewers`, { data: {
      reviewers: { emails: emails.slice(0, 10) }, message: limpaTexto(b.mensagem, 1000) || 'Você foi convidado para revisar no Frame.io.',
      notify_by_email: b.avisar !== false } });
    res.json({ ok: true });
  }));

  r.delete('/links/:id/revisores', autenticar, envolve(async (req, res) => {
    const email = limpaTexto((req.body || {}).email, 200).toLowerCase();
    if (!emailValido(email)) throw falha(400, 'E-mail inválido.');
    await fio.api('DELETE', `/accounts/${fio.conta()}/shares/${encodeURIComponent(req.params.id)}/reviewers`,
                  { data: { reviewers: { emails: [email] } } });
    res.json({ ok: true });
  }));

  // ── link rápido do vídeo (menu do botão direito) ────────────────────────────
  // "Este vídeo já está em algum link?" O Frame.io não responde isso direto: lê
  // os links do projeto e o que há em cada um, e guarda o índice por 5 min
  // (limpo quando um link muda pelo FramePlus). Conta o vídeo, a pilha dele ou
  // qualquer versão da pilha — o link da pilha mostra sempre a versão nova.
  const indiceLinks = new Map();                // projeto → { em, promessa | mapa: asset → [link] }
  const INDICE_LINKS_MS = 5 * 60 * 1000;
  const esquecerLinks = (projeto) => { if (projeto) indiceLinks.delete(projeto); else indiceLinks.clear(); };
  async function linksDoProjeto(projeto) {
    const c = indiceLinks.get(projeto);
    if (c && Date.now() - c.em < INDICE_LINKS_MS) return c.promessa;
    const promessa = (async () => {
      const conta = fio.conta();
      const shares = await fio.tudo(`/accounts/${conta}/projects/${encodeURIComponent(projeto)}/shares`);
      const mapa = new Map();
      const fila = shares.filter((s) => s.enabled !== false).slice();
      const trabalhar = async () => {
        for (let s = fila.shift(); s; s = fila.shift()) {
          const assets = await fio.tudo(`/accounts/${conta}/shares/${encodeURIComponent(s.id)}/assets`).catch(() => []);
          for (const a of assets) {
            if (!mapa.has(a.id)) mapa.set(a.id, []);
            mapa.get(a.id).push(link(s));
          }
        }
      };
      await Promise.all([trabalhar(), trabalhar(), trabalhar(), trabalhar()]);
      return mapa;
    })();
    indiceLinks.set(projeto, { em: Date.now(), promessa });
    promessa.catch(() => indiceLinks.delete(projeto));
    return promessa;
  }
  // ids: o vídeo e, numa pilha, a pilha e as versões dela.
  async function idsDoVideo(id) {
    const conta = fio.conta();
    const pilha = await fio.api('GET', `/accounts/${conta}/version_stacks/${encodeURIComponent(id)}`).then((j) => j.data).catch(() => null);
    if (pilha) {
      const filhos = await fio.tudo(`/accounts/${conta}/version_stacks/${encodeURIComponent(id)}/children`).catch(() => []);
      return { tipo: 'version_stack', nome: (pilha.head_version && pilha.head_version.name) || pilha.name, projeto: pilha.project_id,
               ids: [id, ...filhos.map((f) => f.id)] };
    }
    const f = (await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(id)}`)).data;
    // Uma versão dentro de uma pilha: vale a pilha.
    const dono = f.parent_id ? await fio.api('GET', `/accounts/${conta}/version_stacks/${encodeURIComponent(f.parent_id)}`).then((j) => j.data).catch(() => null) : null;
    if (dono) return idsDoVideo(dono.id);
    return { tipo: 'file', nome: f.name, projeto: f.project_id, ids: [id] };
  }
  async function linksDoVideo(id) {
    const v = await idsDoVideo(id);
    const mapa = await linksDoProjeto(v.projeto);
    const vistos = new Map();
    for (const x of v.ids) for (const l of mapa.get(x) || []) if (!vistos.has(l.id)) vistos.set(l.id, Object.assign({ pela_pilha: x === v.ids[0] && v.tipo === 'version_stack' }, l));
    return { video: v, links: [...vistos.values()].filter((l) => l.ativo && l.url) };
  }
  r.get('/videos/:id/links', autenticar, envolve(async (req, res) => {
    const { video, links } = await linksDoVideo(String(req.params.id));
    res.json({ alvo: video.ids[0], tipo: video.tipo, links });
  }));
  // Gerar link: um link público com o nome do vídeo. Numa pilha, o link é da
  // pilha (a V2, V3… aparecem nele sozinhas). Se já existe um, devolve esse.
  r.post('/videos/:id/link-rapido', autenticar, envolve(async (req, res) => {
    const { video, links } = await linksDoVideo(String(req.params.id));
    if (links.length) return res.json({ link: links[0], criado: false });
    const nome = limpaTexto(video.nome, 175) || 'Vídeo';
    const s = (await fio.api('POST', `/accounts/${fio.conta()}/projects/${encodeURIComponent(video.projeto)}/shares`,
                             { data: { name: nome, type: 'asset', access: 'public', asset_ids: [video.ids[0]] } })).data;
    esquecerLinks(video.projeto);
    res.json({ link: link(s), criado: true });
  }));
  // Vídeo solto que virou pilha (V2 chegou): os links que tinham o vídeo passam a
  // ter a pilha, para mostrar a versão nova. Falha aqui não atrapalha o envio.
  async function levarLinksParaPilha(projeto, arquivo, pilha) {
    if (!projeto || !arquivo || !pilha) return 0;
    esquecerLinks(projeto);
    const conta = fio.conta(), mapa = await linksDoProjeto(projeto);
    const comPilha = new Set((mapa.get(pilha) || []).map((l) => l.id));
    let n = 0;
    for (const l of mapa.get(arquivo) || []) {
      if (!comPilha.has(l.id)) await fio.api('POST', `/accounts/${conta}/shares/${encodeURIComponent(l.id)}/assets`, { data: { asset_id: pilha } });
      await fio.api('DELETE', `/accounts/${conta}/shares/${encodeURIComponent(l.id)}/assets/${encodeURIComponent(arquivo)}`).catch(() => {});
      n++;
    }
    esquecerLinks(projeto);
    return n;
  }

  // ── reordenar as versões de uma pilha ───────────────────────────────────────
  // A tela manda a ordem nova (v1 primeiro, a atual por último). O Frame.io
  // reordena um vídeo por vez ("para o topo"): pondo cada um no topo, na ordem,
  // o último fica em cima — a versão atual. A ordem fica anotada aqui para a
  // numeração (v1, v2…) seguir a escolhida, e não mais a data de envio.
  r.put('/pilhas/:id/ordem', autenticar, envolve(async (req, res) => {
    const conta = fio.conta(), id = String(req.params.id);
    const ordem = [].concat((req.body || {}).ordem || []).map(String);
    const filhos = (await fio.tudo(`/accounts/${conta}/version_stacks/${encodeURIComponent(id)}/children`)).filter((x) => x.type === 'file');
    const ids = new Set(filhos.map((f) => f.id));
    if (ordem.length !== ids.size || new Set(ordem).size !== ordem.length || ordem.some((x) => !ids.has(x)))
      throw falha(409, 'A pilha mudou enquanto você reordenava. Abra de novo e tente outra vez.');
    for (const f of ordem) {
      await fio.api('PATCH', `/accounts/${conta}/version_stacks/${encodeURIComponent(id)}/versions`, { data: { target_file_id: f, move_to: 'top' } });
    }
    (D().ordem_pilhas || (D().ordem_pilhas = {}))[id] = ordem;
    await loja.salvar();
    await youtube.mudou(ordem[ordem.length - 1]);
    res.json({ ok: true });
  }));

  // ── fila da equipe ──────────────────────────────────────────────────────────
  // Cada FramePlus sobe os arquivos do próprio disco, então a fila de verdade é
  // de cada computador. Aqui fica só o retrato: cada app manda a fila dele a cada
  // poucos segundos (enquanto tem envio) e recebe de volta as ordens que um admin
  // deixou (tirar da fila, reordenar, cancelar o envio em andamento). Fica em
  // memória: se o servidor reinicia, o próximo retrato (3 s) refaz tudo.
  const filasEquipe = new Map();        // computador → retrato
  const ordensFila = new Map();         // computador → [ordem]
  const FILA_SEM_SINAL_MS = 20000, FILA_ESQUECE_MS = 5 * 60000;
  const itemFila = (x) => (x && typeof x === 'object' ? {
    id: limpaTexto(String(x.id ?? ''), 40), arq: limpaTexto(x.arq, 200), titulo: limpaTexto(x.titulo, 80),
    pasta: limpaTexto(x.pasta, 120), etapa: limpaTexto(x.etapa, 60),
    progresso: Number.isFinite(+x.progresso) ? Math.max(0, Math.min(100, +x.progresso)) : null } : null);
  r.put('/fila/minha', autenticar, envolve(async (req, res) => {
    const b = req.body || {};
    const id = limpaTexto(b.computador, 64);
    if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw falha(400, 'Computador inválido.');
    const antes = filasEquipe.get(id);
    if (antes && antes.usuario_id !== req.usuario.id && Date.now() - antes.visto < FILA_SEM_SINAL_MS)
      throw falha(409, 'Este computador está em uso por outra pessoa.');
    const atual = itemFila(b.atual);
    const fila = (Array.isArray(b.fila) ? b.fila.slice(0, 200) : []).map(itemFila).filter((x) => x && x.id);
    if (!atual && !fila.length) filasEquipe.delete(id);
    else filasEquipe.set(id, { computador: id, maquina: limpaTexto(b.maquina, 80), usuario_id: req.usuario.id,
                               usuario: req.usuario.nome || req.usuario.usuario, atual, fila, visto: Date.now() });
    const ordens = ordensFila.get(id) || [];
    ordensFila.delete(id);
    res.json({ ordens });
  }));
  r.get('/fila', autenticar, soAdmin, (req, res) => {
    const agora = Date.now();
    for (const [k, v] of filasEquipe) if (agora - v.visto > FILA_ESQUECE_MS) { filasEquipe.delete(k); ordensFila.delete(k); }
    const computadores = [...filasEquipe.values()].sort((a, b) => a.usuario.localeCompare(b.usuario, 'pt-BR'))
      .map((v) => ({ ...v, sem_sinal: agora - v.visto > FILA_SEM_SINAL_MS, visto: new Date(v.visto).toISOString(),
                     pendentes: (ordensFila.get(v.computador) || []).length }));
    res.json({ computadores });
  });
  r.post('/fila/:computador/ordens', autenticar, soAdmin, envolve(async (req, res) => {
    const v = filasEquipe.get(req.params.computador);
    if (!v) throw falha(404, 'Este computador não tem mais envios.');
    const b = req.body || {};
    const tipo = b.tipo, id = limpaTexto(String(b.id ?? ''), 40);
    const ordem = { tipo, por: req.usuario.nome || req.usuario.usuario, em: new Date().toISOString() };
    if (tipo === 'remover') {
      if (!v.fila.some((x) => x.id === id)) throw falha(409, 'Esse envio já saiu da fila.');
      ordem.id = id; v.fila = v.fila.filter((x) => x.id !== id);
    } else if (tipo === 'cancelar') {
      if (!v.atual || v.atual.id !== id) throw falha(409, 'Esse envio já terminou.');
      ordem.id = id; v.atual = { ...v.atual, etapa: 'Cancelando…' };
    } else if (tipo === 'ordem') {
      const ids = Array.isArray(b.ids) ? b.ids.map((x) => String(x)) : [];
      const tem = v.fila.map((x) => x.id);
      if (ids.length !== tem.length || ids.some((x) => !tem.includes(x))) throw falha(409, 'A fila mudou. Confira de novo.');
      ordem.ids = ids; v.fila = ids.map((x) => v.fila.find((f) => f.id === x));
    } else throw falha(400, 'Ordem inválida.');
    const lista = ordensFila.get(v.computador) || [];
    lista.push(ordem); ordensFila.set(v.computador, lista.slice(-50));
    res.json({ ok: true });
  }));

  // ── envio de versões ────────────────────────────────────────────────────────
  // 1) o programa pede as URLs; 2) sobe as partes direto para o Frame.io;
  // 3) avisa que terminou, e aqui o arquivo vira nova versão (se for o caso).
  r.post('/envios', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const { pasta_id: pasta, nome, tamanho, tipo } = req.body || {};
    const chave = /^[a-f0-9]{32}$/i.test(String(req.body?.chave || '')) ? String(req.body.chave).toLowerCase() : null;
    if (!pasta || !nome || !(Number(tamanho) > 0)) throw falha(400, 'Faltam pasta, nome ou tamanho do arquivo.');
    const abertos = D().envios_abertos || (D().envios_abertos = {}), agoraMs = Date.now();
    for (const [k, v] of Object.entries(abertos)) {
      if (Date.parse(v.criado_em || 0) < agoraMs - 6 * 60 * 60 * 1000) delete abertos[k];
    }
    const idempotencia = chave ? `${req.usuario.id}:${chave}` : null;
    const anterior = idempotencia && abertos[idempotencia];
    if (anterior) {
      if (anterior.pasta !== pasta || anterior.nome !== nome || Number(anterior.tamanho) !== Number(tamanho))
        throw falha(409, 'Esta tentativa de envio já pertence a outro arquivo. Inicie novamente.');
      return res.json(anterior.resposta);
    }
    // O Frame.io não aceita media_type na criação ("Unexpected field"): deduz
    // pela extensão e devolve na resposta — e é ESSE o Content-Type que o PUT de
    // cada parte tem de mandar. O tipo que o programa calculou fica de reserva.
    const mediaType = /^[a-z]+\/[a-z0-9.+-]+$/i.test(String(tipo || '')) ? String(tipo) : undefined;
    const j = await fio.api('POST', `/accounts/${conta}/folders/${encodeURIComponent(pasta)}/files/local_upload`,
                            { data: { name: limpaTexto(nome, 255), file_size: Number(tamanho) } });
    const resposta = { arquivo_id: j.data.id, media_type: j.data.media_type || mediaType || null,
      partes: (j.data.upload_urls || []).map((u) => ({ url: u.url, tamanho: u.size })) };
    if (idempotencia) {
      abertos[idempotencia] = { usuario_id: req.usuario.id, pasta, nome, tamanho: Number(tamanho),
        criado_em: agora(), resposta };
      await loja.salvar();
    }
    res.json(resposta);
  }));

  r.post('/envios/:id/concluir', autenticar, envolve(async (req, res) => {
    const conta = fio.conta();
    const novo = req.params.id;
    const { versao_de: base, tipo_base: tipo } = req.body || {};
    const registro = Object.values(D().envios_abertos || {}).find((x) =>
      x.usuario_id === req.usuario.id && x.resposta?.arquivo_id === novo);
    if (registro?.resultado) return res.json(registro.resultado);
    const confirmacaoCurta = (req.body || {}).confirmacao_curta === true;
    // Clientes novos confirmam em chamadas curtas. Assim o proxy nunca segura
    // uma única resposta por dois minutos enquanto o arquivo já aparece no Frame.io.
    let status = null;
    const tentativasStatus = confirmacaoCurta ? 1 : 40;
    for (let i = 0; i < tentativasStatus; i++) {
      const s = await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(novo)}/status`).catch(() => null);
      status = s && s.data;
      if (status && status.upload_failed) throw falha(502, 'O Frame.io não conseguiu receber o arquivo. Tente enviar de novo.');
      if (status && status.upload_complete) break;
      if (!confirmacaoCurta) await new Promise((ok) => setTimeout(ok, 3000));
    }
    if (!status?.upload_complete) {
      if (confirmacaoCurta) return res.status(202).json({ arquivo_id: novo, aguardando: true });
      throw falha(504, 'O Frame.io ainda está processando o arquivo. O FramePlus tentará confirmar novamente.');
    }
    if (registro?.finalizando_ate > Date.now())
      return res.status(202).json({ arquivo_id: novo, aguardando: true, finalizando: true });
    if (registro) {
      registro.finalizando_ate = Date.now() + 120000;
      await loja.salvar();
    }
    try {
    let resultado = { arquivo_id: novo };
    if (base) {
      if (tipo === 'version_stack') {
        // Já é uma pilha: o arquivo novo entra nela e vira a versão mais recente.
        await fio.api('PATCH', `/accounts/${conta}/files/${encodeURIComponent(novo)}/move`, { data: { parent_id: base } });
        resultado.pilha_id = base;
      } else {
        // Primeira revisão: o original e o novo viram uma pilha (v1, v2).
        const orig = (await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(base)}`)).data;
        const p = await fio.api('POST', `/accounts/${conta}/folders/${orig.parent_id}/version_stacks`,
                                { data: { file_ids: [base, novo] } });
        resultado.pilha_id = p.data && p.data.id;
        if (resultado.pilha_id) await levarLinksParaPilha(orig.project_id, base, resultado.pilha_id).catch((e) => console.error('[framyo] links → pilha:', e.message));
        // O vídeo virou pilha de versões: o responsável vai junto.
        if (resultado.pilha_id && D().responsaveis[base]) {
          D().responsaveis[resultado.pilha_id] = D().responsaveis[base];
          delete D().responsaveis[base];
          await loja.salvar();
        }
      }
    }
    const a = (await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(novo)}?include=project`)).data;
    resultado.view_url = a.view_url;
    // Feed do Início: quem subiu o quê, onde.
    if (!D().envios.some((e) => e.arquivo_id === novo)) D().envios.unshift({
      id: crypto.randomBytes(6).toString('hex'), em: agora(), usuario_id: req.usuario.id, usuario: req.usuario.usuario,
      nome: req.usuario.nome, arquivo_id: novo, arquivo_nome: a.name || limpaTexto((req.body || {}).nome, 255),
      pilha_id: resultado.pilha_id || null, versao: !!base, projeto_id: a.project_id,
      projeto_nome: (a.project && a.project.name) || '', view_url: a.view_url });
    if (D().envios.length > 300) D().envios.length = 300;
    await loja.salvar().catch((e) => console.error('[framyo] feed:', e.message));
    await youtube.autorizar(novo, { usuario_id: req.usuario.id, em: agora() });
    if (registro) {
      registro.resultado = resultado;
      registro.concluido_em = agora();
      delete registro.finalizando_ate;
      await loja.salvar();
    }
    res.json(resultado);
    } catch (ex) {
      if (registro) {
        delete registro.finalizando_ate;
        await loja.salvar().catch(() => {});
      }
      throw ex;
    }
  }));

  // ── Início: últimos envios da equipe e últimos comentários ──────────────────
  // "Para quem" é o comentário, decidido na hora (o responsável pode ter sido
  // definido depois do comentário): o responsável do vídeo ou da pilha em que
  // ele está; sem responsável, quem tem o projeto atribuído.
  function paraQuem(e) {
    const r = responsavelDe(e.arquivo_id, e.pai_id);
    if (r) return [r.usuario];
    return D().usuarios.filter((x) => x.ativo !== false && (x.projetos || []).includes(e.projeto_id)).map((x) => x.usuario);
  }

  r.get('/feed', autenticar, envolve(async (req, res) => {
    const u = req.usuario;
    const restrito = !u.admin && (u.projetos || []).length;
    const ve = (x) => !restrito || u.projetos.includes(x.projeto_id);
    const n = Math.min(Number(req.query.n) || 40, 100);
    // Por data do comentário: os recuperados entram no fim da lista, fora de ordem.
    const comentarios = D().eventos.filter((e) => e.tipo === 'comentario' && ve(e))
      .sort((a, b) => (Date.parse(b.criado_em) || 0) - (Date.parse(a.criado_em) || 0) || b.seq - a.seq).slice(0, n);
    // Avisos antigos não guardavam a pasta/pilha do vídeo: busca uma vez e guarda.
    const sem = comentarios.filter((e) => e.pai_id === undefined && e.arquivo_id);
    if (sem.length && D().frameio && D().frameio.refresh_token) {
      const conta = fio.conta();
      await Promise.all(sem.map(async (e) => {
        const a = await fio.api('GET', `/accounts/${conta}/files/${encodeURIComponent(e.arquivo_id)}`).catch(() => null);
        e.pai_id = (a && a.data && a.data.parent_id) || null;
      }));
      await loja.salvar().catch(() => {});
    }
    res.json({
      envios: D().envios.filter(ve).slice(0, n),
      comentarios: comentarios.map((e) => Object.assign({}, e, { para: paraQuem(e) })),
    });
  }));

  // ── atualização do programa ─────────────────────────────────────────────────
  // O admin publica o instalador novo pelo Framyo (Admin › Atualizações): ele
  // vai em partes de até 8 MB (o Cloudinary limita arquivos "raw" a 10 MB no
  // plano grátis) para o Cloudinary, e o servidor guarda o manifesto: versão,
  // tamanho, SHA-256 e as URLs das partes. Os programas perguntam aqui se há
  // versão nova, baixam as partes, juntam, conferem o SHA-256 e instalam por
  // cima. Só a última versão fica na nuvem: ao publicar, a anterior é apagada.
  const PARTE_MAX = 9 * 1024 * 1024;
  // Além do instalador: "pacote" = os arquivos do programa; "diferenca" = só os
  // que mudaram desde a versão anterior (para quem está nela).
  const TIPOS_EXTRA = ['pacote', 'diferenca'];
  const ACEITA = ['diferenca', 'instalador_depois'];      // o construir.py confere antes de publicar
  const versaoValida = (v) => /^\d{1,3}(\.\d{1,3}){1,3}$/.test(String(v || ''));
  const partesLocais = new Map();                // só testes (sem Cloudinary): versão -> [Buffer]
  const nuvem = () => (process.env.FRAMYO_TESTE_NUVEM ? nuvemDeTeste : process.env.CLOUDINARY_URL ? require('cloudinary').v2 : null);
  const pastaNuvem = (v) => `framyo/atualizacoes/${v}`;
  // O Cloudinary olha o conteúdo e recusa executáveis ("extension bin are not
  // allowed"), qualquer que seja o nome. As partes vão embaralhadas (XOR com uma
  // chave fixa) e este servidor desembaralha no download (/atualizacao/baixar).
  const CHAVE_PARTE = crypto.createHash('sha256').update('framyo-atualizacao').digest();
  const embaralhar = (buf, inicio = 0) => {
    const saida = Buffer.allocUnsafe(buf.length);
    for (let i = 0; i < buf.length; i++) saida[i] = buf[i] ^ CHAVE_PARTE[(inicio + i) % CHAVE_PARTE.length];
    return saida;
  };
  // Só nos testes: um "Cloudinary" na memória que recusa executáveis como o real.
  const guardadosTeste = new Map();
  const nuvemDeTeste = {
    uploader: { upload_stream: (op, cb) => ({ end: (buf) => {
      if (buf[0] === 0x4d && buf[1] === 0x5a) return cb(new Error('resources with extension bin are not allowed'));
      guardadosTeste.set(op.public_id, buf);
      cb(null, { secure_url: `${process.env.FRAMYO_TESTE_NUVEM}/${encodeURIComponent(op.public_id)}` });
    } }) },
    api: { delete_resources_by_prefix: async (prefixo) => { for (const k of [...guardadosTeste.keys()]) if (k.startsWith(prefixo)) guardadosTeste.delete(k); } },
  };
  if (process.env.FRAMYO_TESTE_NUVEM) {
    r.get('/atualizacao/teste-nuvem/:id', (req, res) => {
      const b = guardadosTeste.get(req.params.id);
      return b ? res.type('application/octet-stream').send(b) : res.status(404).json({ erro: 'não existe' });
    });
  }

  // O construir.py publica sozinho com a chave de publicação (variável
  // FRAMYO_CHAVE_PUBLICAR no Render = arquivo publicar.chave na pasta do Framyo).
  // Sem a chave, só um admin logado publica.
  function publicador(req, res, next) {
    const chave = String(req.headers['x-framyo-chave-publicar'] || '');
    // Só a impressão (SHA-256) da chave fica aqui: ela não publica nada e não
    // revela a chave, que mora só em publicar.chave no computador do build.
    // FRAMYO_CHAVE_PUBLICAR no Render, se existir, troca a chave sem mexer no código.
    const certa = process.env.FRAMYO_CHAVE_PUBLICAR
      ? crypto.createHash('sha256').update(process.env.FRAMYO_CHAVE_PUBLICAR).digest('hex') : IMPRESSAO_CHAVE_PUBLICAR;
    if (chave) {
      const a = crypto.createHash('sha256').update(chave).digest(), b = Buffer.from(certa, 'hex');
      if (chave.length >= 32 && b.length === 32 && crypto.timingSafeEqual(a, b)) {
        req.usuario = { id: 'construir', usuario: 'construir', admin: true };
        return next();
      }
      return res.status(401).json({ erro: 'Chave de publicação inválida (confira FRAMYO_CHAVE_PUBLICAR no Render).' });
    }
    autenticar(req, res, () => soAdmin(req, res, next));
  }
  const leitorDaVersao = (req, res, next) => (req.headers['x-framyo-chave-publicar'] ? publicador(req, res, next) : autenticar(req, res, next));

  r.get('/atualizacao', leitorDaVersao, (req, res) => {
    const a = D().atualizacao;
    const lista = (partes, tipo) => partes.map((p, i) => ({ tamanho: p.tamanho,
      url: p.embaralhada ? `${URL_PUBLICA}/api/framyo/atualizacao/baixar/${a.versao}/${i}${tipo}` : p.url }));
    const conjunto = (c, tipo) => (c ? { tamanho: c.tamanho, sha256: c.sha256, partes: lista(c.partes, tipo) } : null);
    // "partes" = o instalador (.exe), para instalar do zero e para os Framyo antigos.
    // "pacote" = só os arquivos do programa (.zip): o Framyo já instalado extrai e
    // reinicia, sem baixar nem rodar executável nenhum (é o que não dispara antivírus).
    res.json(a ? { versao: a.versao, nome: a.nome, tamanho: a.tamanho, sha256: a.sha256, notas: a.notas || '',
                   publicado_em: a.publicado_em, partes: lista(a.partes, ''),
                   pacote: conjunto(a.pacote, '?tipo=pacote'),
                   diferenca: a.diferenca ? { ...conjunto(a.diferenca, '?tipo=diferenca'), de: a.diferenca.de } : null, aceita: ACEITA }
               : { versao: null, aceita: ACEITA });
  });

  // Download de uma parte da nuvem, já desembaralhada. Sem login: o instalador
  // não tem segredo, e quem baixa (bandeja) confere o SHA-256 no fim.
  r.get('/atualizacao/baixar/:versao/:n', async (req, res) => {
    const a = D().atualizacao;
    const partes = a && (TIPOS_EXTRA.includes(req.query.tipo) ? (a[req.query.tipo] && a[req.query.tipo].partes) : a.partes);
    const p = a && a.versao === req.params.versao && partes && partes[Number(req.params.n)];
    if (!p || !p.embaralhada) return res.status(404).json({ erro: 'Parte não existe.' });
    try {
      const r2 = await fetch(p.url);
      if (!r2.ok) return res.status(502).json({ erro: 'A nuvem não entregou a parte.' });
      res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': String(p.tamanho), 'Cache-Control': 'no-store' });
      let pos = 0;
      for await (const pedaco of r2.body) {
        const b = Buffer.from(pedaco);
        res.write(embaralhar(b, pos));
        pos += b.length;
      }
      res.end();
    } catch (e) {
      console.error('[framyo] baixar parte:', e.message);
      if (!res.headersSent) res.status(502).json({ erro: 'Falha ao baixar a parte.' }); else res.destroy();
    }
  });

  r.post('/atualizacao/partes/:versao/:n', publicador, express.raw({ type: 'application/octet-stream', limit: PARTE_MAX + 1024 }),
    envolve(async (req, res) => {
      const { versao } = req.params, n = Number(req.params.n);
      if (!versaoValida(versao) || !Number.isInteger(n) || n < 0 || n > 60) throw falha(400, 'Versão ou parte inválida.');
      const dados = req.body;
      if (!Buffer.isBuffer(dados) || !dados.length) throw falha(400, 'Parte vazia.');
      if (dados.length > PARTE_MAX) throw falha(413, 'Parte grande demais (máx. 9 MB).');
      const pacote = TIPOS_EXTRA.includes(req.query.tipo) ? req.query.tipo : '';
      const prefixo = pacote || 'parte';
      const c = nuvem();
      let url;
      if (c) {
        // O Cloudinary recusa extensões de executável (.bin, .exe…): a parte vai
        // sem extensão e, se a conta também recusar, como .txt. O conteúdo é
        // conferido pelo SHA-256 no download, a extensão não importa.
        const embaralhada = embaralhar(dados);
        const subir = (ext) => new Promise((ok, erro) => {
          c.uploader.upload_stream({ resource_type: 'raw', public_id: `${pastaNuvem(versao)}/${prefixo}-${String(n).padStart(2, '0')}${ext}`,
                                     overwrite: true, invalidate: true }, (e, x) => (e ? erro(e) : ok(x))).end(embaralhada);
        });
        let r2, ultimoErro;
        for (const ext of ['', '.txt']) {
          try { r2 = await subir(ext); break; } catch (e) { ultimoErro = e; }
        }
        if (!r2) throw falha(502, 'O Cloudinary recusou a parte: ' + (ultimoErro && ultimoErro.message));
        url = r2.secure_url;
      } else {
        const chave = versao + (pacote ? '|' + pacote : '');
        const lista = partesLocais.get(chave) || [];
        lista[n] = dados;
        partesLocais.set(chave, lista);
        url = `${URL_PUBLICA}/api/framyo/atualizacao/local/${versao}/${n}${pacote ? '?tipo=' + pacote : ''}`;
      }
      const pend = D().atualizacao_envio && D().atualizacao_envio.versao === versao ? D().atualizacao_envio : { versao, partes: [] };
      const destino = pacote ? (pend[pacote] = pend[pacote] || []) : pend.partes;
      destino[n] = { url, tamanho: dados.length, sha256: crypto.createHash('sha256').update(dados).digest('hex'), embaralhada: !!c };
      D().atualizacao_envio = pend;
      await loja.salvar();
      res.json({ ok: true, n, url });
    }));

  // só nos testes (sem Cloudinary): serve a parte guardada na memória
  r.get('/atualizacao/local/:versao/:n', (req, res) => {
    if (process.env.CLOUDINARY_URL) return res.status(404).json({ erro: 'Rota do FramePlus não existe.' });
    const p = (partesLocais.get(req.params.versao + (TIPOS_EXTRA.includes(req.query.tipo) ? '|' + req.query.tipo : '')) || [])[Number(req.params.n)];
    if (!p) return res.status(404).json({ erro: 'Parte não existe.' });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.end(p);
  });

  // As partes enviadas têm de ser todas, do tamanho dito, e vir com o SHA-256.
  function conferirPartes(dito, enviadas, nome) {
    const qtd = Number(dito.partes);
    const partes = (enviadas || []).slice(0, qtd);
    if (!qtd || partes.length !== qtd || partes.some((p) => !p)) throw falha(409, `Faltam partes do ${nome}. Envie de novo.`);
    const tamanho = partes.reduce((s, p) => s + p.tamanho, 0);
    if (Number(dito.tamanho) !== tamanho) throw falha(409, `O tamanho do ${nome} não bate (${tamanho} x ${dito.tamanho}). Envie de novo.`);
    if (!/^[0-9a-f]{64}$/.test(String(dito.sha256 || ''))) throw falha(400, `SHA-256 do ${nome} inválido.`);
    return { tamanho, sha256: dito.sha256, partes };
  }
  const envioDe = (versao) => {
    const pend = D().atualizacao_envio;
    if (!pend || pend.versao !== versao) throw falha(409, 'Envie as partes antes de publicar.');
    return pend;
  };

  // Publica a versão para todos. O instalador pode vir junto ou depois
  // (/atualizacao/instalador): quem já tem o FramePlus usa só o pacote.
  r.post('/atualizacao/publicar', publicador, envolve(async (req, res) => {
    const b = req.body || {};
    const versao = String(b.versao || '');
    if (!versaoValida(versao)) throw falha(400, 'Versão inválida (ex.: 1.5.0).');
    const pend = envioDe(versao);
    if (!b.partes && !b.pacote) throw falha(400, 'Envie o programa ou o instalador.');
    const inst = b.partes ? conferirPartes(b, pend.partes, 'instalador') : { tamanho: 0, sha256: null, partes: [] };
    const pacote = b.pacote ? conferirPartes(b.pacote, pend.pacote, 'pacote') : null;
    const diferenca = b.diferenca ? { ...conferirPartes(b.diferenca, pend.diferenca, 'pacote de diferença'), de: String(b.diferenca.de || '') } : null;
    if (diferenca && (!pacote || !versaoValida(diferenca.de))) throw falha(400, 'Diferença sem o pacote inteiro ou sem a versão de origem.');
    const anterior = D().atualizacao;
    D().atualizacao = { versao, nome: limpaTexto(b.nome, 120) || `FramePlus Setup ${versao}.exe`, ...inst,
                        notas: limpaTexto(b.notas, 2000), pacote, diferenca, publicado_em: agora(), por: req.usuario.id };
    delete D().atualizacao_envio;
    await loja.salvar();
    // só a última versão fica na nuvem
    const c = nuvem();
    if (c && anterior && anterior.versao !== versao) {
      await c.api.delete_resources_by_prefix(pastaNuvem(anterior.versao) + '/', { resource_type: 'raw' })
        .catch((e) => console.error('[framyo] apagar versão antiga:', e.message));
    }
    res.json({ ok: true, versao, tamanho: inst.tamanho, partes: inst.partes.length });
  }));

  // O instalador da versão que já está no ar.
  r.post('/atualizacao/instalador', publicador, envolve(async (req, res) => {
    const b = req.body || {}, a = D().atualizacao, versao = String(b.versao || '');
    if (!a || a.versao !== versao) throw falha(409, 'Publique a versão antes do instalador dela.');
    Object.assign(a, conferirPartes(b, envioDe(versao).partes, 'instalador'), { nome: limpaTexto(b.nome, 120) || a.nome });
    delete D().atualizacao_envio;
    await loja.salvar();
    res.json({ ok: true, versao, tamanho: a.tamanho, partes: a.partes.length });
  }));

  // ── calendário de posts (Google Drive) ──────────────────────────────────────
  const youtube = montarYoutube({ r, loja, fio, autenticar, soAdmin, envolve, pagina,
    urlPublica: URL_PUBLICA, registrarWebhooks });

  postsApi = montarPosts({ r, loja, autenticar, soAdmin, envolve, falha, pessoa, pagina, agora, limpaTexto, urlPublica: URL_PUBLICA });
  const { google } = postsApi;
  montarInstagram({ r, loja, autenticar, soAdmin, envolve, pagina, urlPublica: URL_PUBLICA });
  montarMeets({ r, loja, autenticar, soAdmin, envolve, google });

  // Tasks e histórico ficam no banco próprio do Tasky; identidade, senha,
  // sessão, nome, papel e equipe são os mesmos usuários do FramePlus.
  taskyApi = montarTasky({ r, loja: lojaTasky, lojaUsuarios: loja, autenticar, soAdmin,
    envolve, falha, pessoa, google, confereSenha, definirSenha, lembrarSenha, verSenha, novoId, abrirSessao, usuarioPublico, limiteDeLogin, errou });

  // ── chat privado entre os usuários (arquivos no mesmo Google Drive) ─────────
  chatApi = montarChat({ r, loja, autenticar, envolve, falha, pessoa, agora, limpaTexto, google });

  r.use((req, res) => res.status(404).json({ erro: 'Rota do FramePlus não existe.' }));
  r.use((err, req, res, next) => {        // JSON quebrado e afins: fica aqui dentro
    res.status(err.status || 400).json({ erro: err.type === 'entity.parse.failed' ? 'JSON inválido.' : err.status === 503 ? err.message : 'Pedido inválido.' });
  });

  r.loja = loja;                          // para testes
  r.lojaTasky = lojaTasky;
  return r;
}

module.exports = { roteador };
