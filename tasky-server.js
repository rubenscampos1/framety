'use strict';

// Tasky - painel interno de tarefas da Framety.
// Usa os usuarios e a conexao Google ja mantidos pelo FramePlus, mas guarda
// toda a regra do produto dentro de `tasky` para nao misturar com posts.
const crypto = require('crypto');
const { Readable } = require('stream');

const DRIVE = process.env.FRAMYO_TESTE_GOOGLE_DRIVE || 'https://www.googleapis.com/drive/v3';
const PASTA = 'application/vnd.google-apps.folder';
const RAIZ_PADRAO = process.env.TASKY_DRIVE_ROOT_ID || '11d7X2270jDmwOtxEHu-5fVLfAVljXsx8';
const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const TIMES_PADRAO = ['Framety', 'Illúdio', 'Programação', 'Ultratour'];
const CORES_TIME = ['#7c6cff', '#ff4f87', '#34d6ff', '#4ee6a8'];
const TIPOS_PADRAO = [
  { id: 'animacao-imagens-ia', nome: 'Animação de imagens com IA', pede_quantidade: true },
  { id: 'criacao-imagem-ia', nome: 'Criação de imagem com IA', pede_quantidade: true },
  { id: 'loop-inicial', nome: 'Animação de tela de loop inicial', pede_quantidade: false },
  { id: 'material-sistema', nome: 'Animação de material para sistema', pede_quantidade: false },
  { id: 'video-imersivo-finalizado', nome: 'Vídeo imersivo de cliente finalizado', pede_quantidade: false },
  { id: 'correcao-video-imersivo', nome: 'Correção em vídeo imersivo', pede_quantidade: false },
  { id: 'nova-versao-video-imersivo', nome: 'Subir nova versão de vídeo imersivo', pede_quantidade: false },
];

const texto = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const agora = () => new Date().toISOString();
const slug = (v) => texto(v, 100).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const dataValida = (v) => !v || (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z')));

function montarTasky({ r, loja, lojaUsuarios, autenticar, soAdmin, envolve, falha, pessoa, google, confereSenha, definirSenha, lembrarSenha, verSenha, novoId, abrirSessao, usuarioPublico, limiteDeLogin, errou }) {
  const D = () => loja.dados;
  const U = () => lojaUsuarios.dados;
  const T = () => {
    if (!D().tasky) D().tasky = {};
    const t = D().tasky;
    if (!Array.isArray(t.times) || !t.times.length) t.times = TIMES_PADRAO.map((nome, i) => ({ id: slug(nome), nome, cor: CORES_TIME[i], ordem: i }));
    t.times.forEach((time, i) => { if (!time.cor) time.cor = CORES_TIME[i % CORES_TIME.length]; });
    if (!Array.isArray(t.tipos) || !t.tipos.length) t.tipos = TIPOS_PADRAO.map((x) => ({ ...x, ativo: true }));
    if (!Array.isArray(t.tarefas)) t.tarefas = [];
    if (!Array.isArray(t.cadastros)) t.cadastros = [];
    if (!Number.isFinite(t.sequencia)) t.sequencia = 0;
    if (!Array.isArray(t.movimentos)) t.movimentos = [];
    if (!Number.isFinite(t.mov_seq)) t.mov_seq = 0;
    if (!t.raiz_id) { t.raiz_id = RAIZ_PADRAO; t.raiz_nome = 'RAIZ TASKY'; }
    return t;
  };
  let legadoMigrado = false;
  async function preparar() {
    await Promise.all([loja.pronto(), lojaUsuarios.pronto()]);
    T();
    if (legadoMigrado) return;
    legadoMigrado = true;
    const mapa = new Map();
    for (const antigo of D().usuarios || []) {
      const atual = U().usuarios.find((u) => u.usuario === antigo.usuario)
        || U().usuarios.find((u) => u.nome.toLocaleLowerCase('pt-BR') === antigo.nome.toLocaleLowerCase('pt-BR'));
      if (!atual) continue;
      mapa.set(antigo.id, atual.id);
      if (!atual.equipe && antigo.equipe && timePorId(antigo.equipe)) atual.equipe = antigo.equipe;
    }
    if (mapa.size) {
      for (const t of T().tarefas) {
        t.criador_id = mapa.get(t.criador_id) || t.criador_id;
        t.responsavel_id = mapa.get(t.responsavel_id) || t.responsavel_id;
        for (const m of t.mensagens || []) m.autor_id = mapa.get(m.autor_id) || m.autor_id;
        for (const h of t.historico || []) h.por_id = mapa.get(h.por_id) || h.por_id;
      }
      await Promise.all([loja.salvar(), lojaUsuarios.salvar()]);
    }
  }
  r.use('/tasky', (req, res, next) => preparar().then(() => next(), next));

  let revisao = 0;
  const ouvintes = new Set();
  function publicar(tipo, tarefa) {
    revisao += 1;
    const dados = JSON.stringify({ revisao, tipo: tipo || 'mudou', tarefa_id: tarefa && tarefa.id });
    for (const o of [...ouvintes]) {
      if (!usuarioPorId(o.usuario.id)) { ouvintes.delete(o); try { o.res.end(); } catch { /* já fechado */ } continue; }
      if (tarefa && !podeVer(o.usuario, tarefa)) continue;
      try { o.res.write(`event: mudou\ndata: ${dados}\n\n`); } catch { ouvintes.delete(o); }
    }
  }

  const segredoMidia = crypto.randomBytes(32);
  const membro = (u) => ({ ...usuarioPublico(u), equipe: u.equipe || null });
  const usuarioPorId = (id) => U().usuarios.find((u) => u.id === id && u.ativo !== false);
  const tipoPorId = (id) => T().tipos.find((x) => x.id === id);
  const timePorId = (id) => T().times.find((x) => x.id === id);
  const tarefaPorId = (id) => T().tarefas.find((x) => !x.excluido_em && (x.id === id || x.slug === id));
  const podeVer = (u, t) => {
    const criador = usuarioPorId(t.criador_id);
    return !!(!t.excluido_em && (u.admin || t.criador_id === u.id || t.responsavel_id === u.id
      || (u.equipe && (t.time_id === u.equipe || (criador && criador.equipe === u.equipe)))));
  };
  const podeEditar = (u, t) => !!(u.admin || t.criador_id === u.id);
  const podeConversar = (u, t) => !!(u.admin || t.criador_id === u.id || t.responsavel_id === u.id);
  const historico = (t, por, acao, detalhe) => {
    (t.historico || (t.historico = [])).push({ id: novoId('h_'), por_id: por && por.id, acao, detalhe: detalhe || '', em: agora() });
  };

  // Resgates e transferências viram aviso na área de trabalho pelo FramePlus.
  function movimento(tipo, t, por, para, de) {
    const x = T(); x.mov_seq += 1;
    x.movimentos.push({ seq: x.mov_seq, tipo, tarefa_id: t.id, por_id: por.id, para_id: para ? para.id : null, de_id: de || null, em: agora() });
    if (x.movimentos.length > 300) x.movimentos.splice(0, x.movimentos.length - 300);
  }
  const podeTransferir = (u, t) => !!(t.responsavel_id && !['concluida', 'cancelada'].includes(t.status) && (u.admin || t.responsavel_id === u.id));
  const candidatos = (t) => U().usuarios.filter((x) => x.ativo !== false && x.equipe && x.equipe === t.time_id && x.id !== t.responsavel_id);

  function nomePasta(t) {
    const cliente = slug(t.cliente || 'sem-cliente').slice(0, 35);
    const tipo = slug((tipoPorId(t.tipo_id) || {}).nome || 'task').slice(0, 42);
    return `${t.codigo} - ${cliente} - ${tipo}`;
  }

  // Todo link do Drive que o Tasky mostra abre sem pedir acesso: a pasta da task
  // fica como "qualquer pessoa com o link pode ver" e os arquivos herdam isso.
  async function abrirPasta(t) {
    if (!t.drive_id || t.drive_aberta === t.drive_id) return false;
    try {
      await google.api('POST', `/files/${encodeURIComponent(t.drive_id)}/permissions?supportsAllDrives=true&fields=id`, { type: 'anyone', role: 'reader', allowFileDiscovery: false });
      t.drive_aberta = t.drive_id;
      delete t.acesso_erro;
      return true;
    } catch (e) { t.acesso_erro = `A pasta do Drive ainda pede acesso a quem recebe o link. ${e.message}`; return false; }
  }

  // Criar a pasta leva alguns segundos no Google: quem envia a task não espera.
  // A tela mostra "criando a pasta" e se atualiza sozinha quando ela fica pronta.
  const criandoPasta = new Map(), tentouEm = new Map();
  function garantirPasta(t) {
    if (!criandoPasta.has(t.id)) {
      tentouEm.set(t.id, Date.now());
      criandoPasta.set(t.id, fazerPasta(t).finally(() => criandoPasta.delete(t.id)));
    }
    return criandoPasta.get(t.id);
  }
  function pastaDepois(t) {
    if (t.drive_id || criandoPasta.has(t.id) || Date.now() - (tentouEm.get(t.id) || 0) < 120000) return;
    garantirPasta(t).then(() => loja.salvar()).catch((e) => console.error('[tasky] pasta da task:', e.message))
      .then(() => publicar('pasta', t));
  }
  // Abrir a task mostra na hora o que já se sabe dos arquivos e confere o Drive por trás.
  const conferindo = new Set();
  function arquivosDepois(t) {
    pastaDepois(t);                                       // (servidor reiniciado antes de a pasta nascer)
    if (!t.drive_id || conferindo.has(t.id)) return;
    const retrato = () => JSON.stringify([t.arquivos || [], t.drive_erro || '', t.acesso_erro || '']), antes = retrato();
    conferindo.add(t.id);
    conferirArquivos(t, false).catch((e) => console.error('[tasky] arquivos da task:', e.message))
      .then(() => { conferindo.delete(t.id); if (retrato() !== antes) publicar('arquivos', t); });
  }

  async function fazerPasta(t) {
    if (!google.conectado()) { t.drive_erro = 'A conta Google ainda não foi conectada no FramePlus.'; return; }
    try {
      // O servidor roda em UTC: sem o fuso, a noite do dia 31 cairia no mês seguinte.
      const [ano, numero] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(new Date(t.criado_em)).split('-');
      const mes = `${ano}-${numero} ${MESES[Number(numero) - 1]}`;
      const pai = await google.pastaFilha(T().raiz_id, mes);
      if (!t.drive_id) {
        const f = await google.api('POST', '/files?supportsAllDrives=true&fields=id', { name: nomePasta(t), mimeType: PASTA, parents: [pai] });
        t.drive_id = f.id;
      }
      t.drive_pai = pai;
      delete t.drive_erro;
      await abrirPasta(t);
    } catch (e) { t.drive_erro = e.message; }
  }

  async function conferirArquivos(t, forcar) {
    if (!t.drive_id || !google.conectado()) return;
    if (!forcar && t.arquivos_em && Date.now() - Date.parse(t.arquivos_em) < 120000) return;
    if (await abrirPasta(t)) await loja.salvar();      // tasks criadas antes desta regra
    try {
      const q = `'${t.drive_id}' in parents and trashed = false`;
      const qs = new URLSearchParams({ q, supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', pageSize: '100',
        fields: 'files(id,name,mimeType,size,webViewLink,thumbnailLink,createdTime)' });
      const j = await google.api('GET', `/files?${qs}`);
      t.arquivos = (j.files || []).filter((f) => f.mimeType !== PASTA).sort((a, b) => a.name.localeCompare(b.name, 'pt', { numeric: true }))
        .map((f) => ({ id: f.id, nome: f.name, tipo: f.mimeType, tamanho: Number(f.size) || 0, url: f.webViewLink, criado_em: f.createdTime }));
      t.arquivos_em = agora();
      delete t.drive_erro;
    } catch (e) { t.drive_erro = e.message; }
  }

  function assinar(tarefa, arquivo, modo, exp) {
    return crypto.createHmac('sha256', segredoMidia).update(`${tarefa}|${arquivo}|${modo}|${exp}`).digest('hex').slice(0, 32);
  }
  function linkMidia(tarefa, arquivo, modo) {
    const exp = Math.floor(Date.now() / 1000) + 6 * 3600;
    return `/api/framyo/tasky/midia/${encodeURIComponent(tarefa)}/${encodeURIComponent(arquivo)}?modo=${modo}&exp=${exp}&sig=${assinar(tarefa, arquivo, modo, exp)}`;
  }

  function publico(t, u, completo) {
    const tipo = tipoPorId(t.tipo_id);
    const time = timePorId(t.time_id);
    const arquivos = (t.arquivos || []).map((a) => ({ ...a, capa: linkMidia(t.id, a.id, 'capa'), arquivo: linkMidia(t.id, a.id, 'arquivo') }));
    return {
      id: t.id, slug: t.slug, codigo: t.codigo, tipo: tipo || { id: t.tipo_id, nome: 'Tipo removido' }, time: time || { id: t.time_id, nome: 'Time removido' },
      urgencia: t.urgencia, prazo: t.prazo || null, quantidade: t.quantidade || null, cliente: t.cliente || '', comentario: t.comentario || '',
      assets_url: t.assets_url || '', final_url: t.final_url || '', status: t.status, criado_em: t.criado_em, atualizado_em: t.atualizado_em,
      resgatado_em: t.resgatado_em || null, concluido_em: t.concluido_em || null, criador: membro(usuarioPorId(t.criador_id) || { id: t.criador_id, nome: 'Usuário removido' }),
      responsavel: t.responsavel_id ? membro(usuarioPorId(t.responsavel_id) || { id: t.responsavel_id, nome: 'Usuário removido' }) : null,
      drive_url: t.drive_id ? `https://drive.google.com/drive/folders/${t.drive_id}` : null, drive_erro: t.drive_erro || t.acesso_erro || null,
      drive_criando: !t.drive_id && criandoPasta.has(t.id),
      arquivos, arquivos_em: t.arquivos_em || null, mensagens_n: (t.mensagens || []).length,
      permissoes: { editar: podeEditar(u, t), excluir: podeEditar(u, t), resgatar: !!u.equipe && u.equipe === t.time_id && !t.responsavel_id && t.status === 'aberta', conversar: podeConversar(u, t), admin: !!u.admin },
      ...(completo ? { transferir_para: podeTransferir(u, t) ? candidatos(t).map((x) => ({ id: x.id, nome: x.nome })) : null, mensagens: (t.mensagens || []).map((m) => ({ ...m, autor: membro(usuarioPorId(m.autor_id) || { id: m.autor_id, nome: 'Usuário removido' }) })),
        historico: (t.historico || []).map((h) => ({ ...h, por: h.por_id ? membro(usuarioPorId(h.por_id) || { id: h.por_id, nome: 'Usuário removido' }) : null })) } : {}),
    };
  }

  r.post('/tasky/frameplus/sessao', autenticar, (req, res) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    res.json({ token, usuario: membro(req.usuario) });
  });

  function apelidoLivre(nome) {
    const base = slug(nome).slice(0, 36) || 'usuario';
    let usuario = base, n = 2;
    const existe = (v) => U().usuarios.some((u) => u.usuario === v) || T().cadastros.some((c) => c.usuario === v);
    while (existe(usuario)) usuario = `${base.slice(0, 36 - String(n).length)}-${n++}`;
    return usuario;
  }
  // Fácil de ditar e de digitar, sorteada: "Nolipa4827".
  function senhaNova() {
    const letra = (s) => s[crypto.randomInt(s.length)];
    const silabas = Array.from({ length: 3 }, () => letra('bcdfglmnprstv') + letra('aeiou')).join('');
    return silabas[0].toUpperCase() + silabas.slice(1) + String(crypto.randomInt(10000)).padStart(4, '0');
  }

  r.post('/tasky/cadastro', envolve(async (req, res) => {
    const nome = texto((req.body || {}).nome, 80);
    const senha = String((req.body || {}).senha || '');
    if (nome.length < 2) throw falha(400, 'Informe seu nome.');
    if (senha.length < 4) throw falha(400, 'A senha precisa ter pelo menos 4 caracteres.');
    const nomeNormalizado = nome.toLocaleLowerCase('pt-BR');
    if (U().usuarios.some((u) => u.nome.toLocaleLowerCase('pt-BR') === nomeNormalizado)) throw falha(409, 'Esse nome já possui uma conta.');
    if (T().cadastros.some((c) => c.nome.toLocaleLowerCase('pt-BR') === nomeNormalizado)) throw falha(409, 'Seu cadastro já está aguardando aprovação.');
    T().cadastros.push({ id: novoId('cad_'), nome, usuario: apelidoLivre(nome), ...definirSenha({}, senha), criado_em: agora() });
    await loja.salvar();
    publicar('cadastro');
    res.json({ ok: true, mensagem: 'Cadastro enviado. Aguarde a aprovação de um administrador.' });
  }));

  r.post('/tasky/login', envolve(async (req, res) => {
    if (!limiteDeLogin(req.ip)) throw falha(429, 'Muitas tentativas. Espere 15 minutos.');
    const nome = texto((req.body || {}).nome, 150).toLocaleLowerCase('pt-BR');
    const senha = String((req.body || {}).senha || '');
    const u = U().usuarios.find((x) => x.ativo !== false && (x.nome.toLocaleLowerCase('pt-BR') === nome || x.usuario === nome.replace(/^@/, '')));
    if (!u || !confereSenha(senha, u.senha)) {
      errou(req.ip);
      const pendente = T().cadastros.some((c) => c.nome.toLocaleLowerCase('pt-BR') === nome || c.usuario === nome.replace(/^@/, ''));
      throw falha(401, pendente ? 'Seu cadastro ainda aguarda aprovação.' : 'Nome ou senha incorretos.');
    }
    lembrarSenha(u, senha);
    const token = abrirSessao(u);
    await lojaUsuarios.salvar();
    res.json({ token, usuario: membro(u) });
  }));

  r.get('/tasky/inicio', autenticar, envolve(async (req, res) => {
    const lista = T().tarefas.filter((t) => podeVer(req.usuario, t));
    res.json({ usuario: membro(req.usuario), times: T().times, tipos: T().tipos.filter((x) => x.ativo !== false),
      membros: U().usuarios.filter((u) => u.ativo !== false && u.equipe && u.equipe === req.usuario.equipe).map(membro),
      tarefas: lista.sort((a, b) => Date.parse(b.criado_em) - Date.parse(a.criado_em)).map((t) => publico(t, req.usuario, false)),
      raiz_url: `https://drive.google.com/drive/folders/${T().raiz_id}`,
      cadastros_pendentes: req.usuario.admin ? T().cadastros.length : 0 });
  }));

  r.get('/tasky/stream', autenticar, (req, res) => {
    res.status(200);
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders && res.flushHeaders();
    const ouvinte = { usuario: req.usuario, res };
    ouvintes.add(ouvinte);
    res.write(`event: pronto\ndata: ${JSON.stringify({ revisao })}\n\n`);
    const pulso = setInterval(() => { try { res.write(': pulso\n\n'); } catch { clearInterval(pulso); } }, 25000);
    req.on('close', () => { clearInterval(pulso); ouvintes.delete(ouvinte); });
  });

  r.get('/tasky/tarefas/:id', autenticar, envolve(async (req, res) => {
    const t = tarefaPorId(req.params.id);
    if (!t || !podeVer(req.usuario, t)) throw falha(404, 'Task não encontrada.');
    arquivosDepois(t);
    res.json({ tarefa: publico(t, req.usuario, true) });
  }));

  // Link copiado: quem tem o endereço lê a task sem login. Só aceita o código
  // sorteado do link (nunca o ID interno) e devolve apenas o que aparece na tela.
  function somenteLeitura(t) {
    const nomeDe = (id) => (usuarioPorId(id) || { nome: 'Usuário removido' }).nome;
    const criador = usuarioPorId(t.criador_id), time = timePorId(t.time_id), tipo = tipoPorId(t.tipo_id);
    const origem = criador && timePorId(criador.equipe);
    const enxuto = (x) => ({ id: x.id, nome: x.nome, cor: x.cor });
    return {
      times: [origem, time].filter(Boolean).map(enxuto),
      tarefa: {
        publica: true, id: t.slug, slug: t.slug, codigo: t.codigo, tipo: { nome: tipo ? tipo.nome : 'Tipo removido' }, time: time ? enxuto(time) : { nome: 'Time removido' },
        urgencia: t.urgencia, prazo: t.prazo || null, quantidade: t.quantidade || null, cliente: t.cliente || '', comentario: t.comentario || '',
        assets_url: t.assets_url || '', final_url: t.final_url || '', status: t.status, criado_em: t.criado_em,
        resgatado_em: t.resgatado_em || null, concluido_em: t.concluido_em || null,
        criador: { nome: nomeDe(t.criador_id), equipe: criador ? criador.equipe : null },
        responsavel: t.responsavel_id ? { nome: nomeDe(t.responsavel_id) } : null,
        drive_url: t.drive_id ? `https://drive.google.com/drive/folders/${t.drive_id}` : null,
        arquivos: (t.arquivos || []).map((a) => ({ nome: a.nome, tipo: a.tipo, url: a.url, capa: linkMidia(t.id, a.id, 'capa'), arquivo: linkMidia(t.id, a.id, 'arquivo') })),
        mensagens: (t.mensagens || []).map((m) => ({ mensagem: m.mensagem, em: m.em, autor: { nome: nomeDe(m.autor_id) } })),
        historico: (t.historico || []).map((h) => ({ acao: h.acao, detalhe: h.detalhe, em: h.em, por: h.por_id ? { nome: nomeDe(h.por_id) } : null })),
        permissoes: {},
      },
    };
  }
  r.get('/tasky/publico/:slug', envolve(async (req, res) => {
    const t = T().tarefas.find((x) => !x.excluido_em && x.slug && x.slug === req.params.slug);
    if (!t) throw falha(404, 'Essa task não existe mais ou o link está incompleto.');
    if (t.arquivos_em) arquivosDepois(t); else await conferirArquivos(t, false);      // sem login não há atualização ao vivo
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
    res.json(somenteLeitura(t));
  }));

  async function guardarNova(t) {
    T().tarefas.push(t);
    try { await loja.salvar(); } catch (e) {              // não gravou: sai, para o novo envio não virar uma task repetida
      const i = T().tarefas.indexOf(t); if (i >= 0) T().tarefas.splice(i, 1);
      throw e;
    }
    pastaDepois(t);
    publicar('criada', t);
  }
  r.post('/tasky/tarefas', autenticar, envolve(async (req, res) => {
    const b = req.body || {};
    const tipo = tipoPorId(texto(b.tipo_id, 80));
    const time = timePorId(texto(b.time_id, 80));
    if (!tipo || tipo.ativo === false) throw falha(400, 'Escolha um tipo de task.');
    if (!time) throw falha(400, 'Escolha o time que vai receber a task.');
    if (!req.usuario.admin && req.usuario.equipe && time.id === req.usuario.equipe) throw falha(400, 'A task deve ser enviada para outro time.');
    if (!dataValida(b.prazo)) throw falha(400, 'Prazo inválido.');
    const quantidade = tipo.pede_quantidade ? Math.max(1, Math.min(999, Number(b.quantidade) || 0)) : null;
    if (tipo.pede_quantidade && !Number(b.quantidade)) throw falha(400, 'Informe a quantidade de imagens.');
    T().sequencia += 1;
    const codigo = `TASK-${String(T().sequencia).padStart(4, '0')}`;
    const t = { id: novoId('tk_'), slug: crypto.randomBytes(9).toString('base64url'), codigo, seq: T().sequencia, tipo_id: tipo.id, time_id: time.id,
      urgencia: ['baixa', 'normal', 'alta', 'urgente'].includes(b.urgencia) ? b.urgencia : 'normal', prazo: texto(b.prazo, 10) || null,
      quantidade, cliente: texto(b.cliente, 120), comentario: texto(b.comentario, 4000), assets_url: texto(b.assets_url, 1000), final_url: texto(b.final_url, 1000),
      status: 'aberta', criador_id: req.usuario.id, responsavel_id: null, criado_em: agora(), atualizado_em: agora(), mensagens: [], historico: [] };
    historico(t, req.usuario, 'criada', `Enviada para ${time.nome}`);
    await guardarNova(t);
    res.json({ tarefa: publico(t, req.usuario, true) });
  }));

  r.put('/tasky/tarefas/:id', autenticar, envolve(async (req, res) => {
    const t = tarefaPorId(req.params.id);
    if (!t || !podeVer(req.usuario, t)) throw falha(404, 'Task não encontrada.');
    if (!podeConversar(req.usuario, t)) throw falha(403, 'Só o solicitante, o responsável ou um administrador podem alterar esta task.');
    const b = req.body || {};
    let devolvida = false;
    if (podeEditar(req.usuario, t)) {
      if (b.tipo_id !== undefined) { const x = tipoPorId(texto(b.tipo_id, 80)); if (!x) throw falha(400, 'Tipo inválido.'); t.tipo_id = x.id; }
      if (b.time_id !== undefined && !t.responsavel_id) { const x = timePorId(texto(b.time_id, 80)); if (!x) throw falha(400, 'Time inválido.'); t.time_id = x.id; }
      if (b.urgencia !== undefined && ['baixa', 'normal', 'alta', 'urgente'].includes(b.urgencia)) t.urgencia = b.urgencia;
      if (b.prazo !== undefined) { if (!dataValida(b.prazo)) throw falha(400, 'Prazo inválido.'); t.prazo = texto(b.prazo, 10) || null; }
      for (const [k, n] of [['cliente', 120], ['comentario', 4000], ['assets_url', 1000]]) if (b[k] !== undefined) t[k] = texto(b[k], n);
      if (!(tipoPorId(t.tipo_id) || {}).pede_quantidade) t.quantidade = null;
      else if (b.quantidade !== undefined) t.quantidade = Math.max(1, Math.min(999, Number(b.quantidade) || 1));
    }
    if (b.final_url !== undefined && (podeEditar(req.usuario, t) || t.responsavel_id === req.usuario.id)) t.final_url = texto(b.final_url, 1000);
    if (b.status !== undefined && (req.usuario.admin || t.responsavel_id === req.usuario.id || t.criador_id === req.usuario.id)) {
      if (!['aberta', 'em_andamento', 'aguardando', 'concluida', 'cancelada'].includes(b.status)) throw falha(400, 'Situação inválida.');
      if (b.status === 'concluida' && !t.responsavel_id) throw falha(400, 'A task precisa ser resgatada antes de concluir.');
      // Aberta com responsável ficaria presa: ninguém mais conseguiria resgatar.
      if (b.status === 'aberta' && t.responsavel_id) { t.responsavel_id = null; t.resgatado_em = null; devolvida = true; }
      t.status = b.status;
      t.concluido_em = b.status === 'concluida' ? (t.concluido_em || agora()) : null;
    }
    t.atualizado_em = agora();
    historico(t, req.usuario, devolvida ? 'devolvida' : 'editada', devolvida ? 'Voltou para a fila' : b.status ? `Status: ${b.status}` : 'Dados atualizados');
    await loja.salvar();
    publicar('editada', t);
    res.json({ tarefa: publico(t, req.usuario, true) });
  }));

  r.post('/tasky/tarefas/:id/resgatar', autenticar, envolve(async (req, res) => {
    const t = tarefaPorId(req.params.id);
    if (!t || !podeVer(req.usuario, t)) throw falha(404, 'Task não encontrada.');
    if (!req.usuario.equipe || req.usuario.equipe !== t.time_id) throw falha(403, 'Somente um membro do time destinatário pode resgatar.');
    if (t.responsavel_id) throw falha(409, 'Outra pessoa já resgatou esta task.');
    if (t.status !== 'aberta') throw falha(409, 'Esta task não está aberta para resgate.');
    t.responsavel_id = req.usuario.id; t.resgatado_em = agora(); t.status = 'em_andamento'; t.atualizado_em = agora();
    historico(t, req.usuario, 'resgatada', 'Responsavel definido');
    movimento('resgatada', t, req.usuario, null);
    await loja.salvar();
    publicar('resgatada', t);
    res.json({ tarefa: publico(t, req.usuario, true) });
  }));

  r.post('/tasky/tarefas/:id/transferir', autenticar, envolve(async (req, res) => {
    const t = tarefaPorId(req.params.id);
    if (!t || !podeVer(req.usuario, t)) throw falha(404, 'Task não encontrada.');
    if (!t.responsavel_id) throw falha(409, 'Esta task ainda não foi resgatada.');
    if (['concluida', 'cancelada'].includes(t.status)) throw falha(409, 'Esta task já foi encerrada.');
    if (!podeTransferir(req.usuario, t)) throw falha(403, 'Só o responsável ou um administrador pode transferir esta task.');
    const para = candidatos(t).find((x) => x.id === texto((req.body || {}).responsavel_id, 80));
    if (!para) throw falha(400, 'Escolha outra pessoa do time que recebeu a task.');
    const anterior = t.responsavel_id;
    t.responsavel_id = para.id; t.atualizado_em = agora();
    historico(t, req.usuario, 'transferida', `Para ${para.nome}`);
    movimento('transferida', t, req.usuario, para, anterior);
    await loja.salvar();
    publicar('transferida', t);
    res.json({ tarefa: publico(t, req.usuario, true) });
  }));

  r.post('/tasky/tarefas/:id/duplicar', autenticar, envolve(async (req, res) => {
    const origem = tarefaPorId(req.params.id);
    if (!origem || !podeVer(req.usuario, origem)) throw falha(404, 'Task não encontrada.');
    T().sequencia += 1;
    const t = { ...origem, id: novoId('tk_'), slug: crypto.randomBytes(9).toString('base64url'), codigo: `TASK-${String(T().sequencia).padStart(4, '0')}`,
      status: 'aberta', criador_id: req.usuario.id, responsavel_id: null, criado_em: agora(), atualizado_em: agora(), resgatado_em: null, concluido_em: null,
      drive_id: null, drive_pai: null, drive_erro: null, arquivos: [], arquivos_em: null, mensagens: [], historico: [] };
    historico(t, req.usuario, 'duplicada', `Criada a partir de ${origem.codigo}`);
    await guardarNova(t);
    res.json({ tarefa: publico(t, req.usuario, true) });
  }));

  r.delete('/tasky/tarefas/:id', autenticar, envolve(async (req, res) => {
    // O cliente sempre envia o ID interno. Nao aceitamos slug aqui: excluir e
    // uma operacao destrutiva e deve apontar para uma unica identidade exata.
    const encontradas = T().tarefas.filter((x) => !x.excluido_em && x.id === req.params.id);
    if (encontradas.length > 1) throw falha(409, 'Existem tasks com identificador duplicado. Nada foi excluido; procure o administrador.');
    const t = encontradas[0];
    if (!t || !podeEditar(req.usuario, t)) throw falha(404, 'Task não encontrada.');
    // Exclusao logica: some de todas as telas, mas o registro permanece no
    // banco para auditoria e recuperacao. A pasta do Drive tambem e preservada.
    t.excluido_em = agora();
    t.excluido_por_id = req.usuario.id;
    t.atualizado_em = t.excluido_em;
    historico(t, req.usuario, 'excluida', 'Removida do Tasky; arquivos do Drive preservados');
    await loja.salvar(); publicar('excluida'); res.json({ ok: true, tarefa_id: t.id });
  }));

  r.post('/tasky/tarefas/:id/mensagens', autenticar, envolve(async (req, res) => {
    const t = tarefaPorId(req.params.id);
    if (!t || !podeVer(req.usuario, t)) throw falha(404, 'Task não encontrada.');
    if (!podeConversar(req.usuario, t)) throw falha(403, 'O chat é do solicitante e de quem resgatou a task.');
    const mensagem = texto((req.body || {}).mensagem, 4000);
    if (!mensagem) throw falha(400, 'Escreva uma mensagem.');
    const m = { id: novoId('m_'), autor_id: req.usuario.id, mensagem, em: agora() };
    (t.mensagens || (t.mensagens = [])).push(m); t.atualizado_em = agora();
    await loja.salvar(); publicar('mensagem', t); res.json({ mensagem: { ...m, autor: membro(req.usuario) } });
  }));

  r.post('/tasky/tarefas/:id/arquivos', autenticar, envolve(async (req, res) => {
    const t = tarefaPorId(req.params.id);
    if (!t || !podeVer(req.usuario, t)) throw falha(404, 'Task não encontrada.');
    if (!t.drive_id) await garantirPasta(t);
    await conferirArquivos(t, true); await loja.salvar(); publicar('arquivos', t);
    res.json({ tarefa: publico(t, req.usuario, true) });
  }));

  r.get('/tasky/midia/:id/:arquivo', envolve(async (req, res) => {
    const t = tarefaPorId(req.params.id); const a = t && (t.arquivos || []).find((x) => x.id === req.params.arquivo);
    const modo = req.query.modo === 'arquivo' ? 'arquivo' : 'capa'; const exp = Number(req.query.exp) || 0;
    const certa = assinar(req.params.id, req.params.arquivo, modo, exp); const recebida = String(req.query.sig || '');
    if (!a || exp < Date.now() / 1000 || recebida.length !== certa.length || !crypto.timingSafeEqual(Buffer.from(recebida), Buffer.from(certa))) throw falha(403, 'Link de prévia vencido.');
    const auth = { Authorization: `Bearer ${await google.token()}` }; let r2;
    if (modo === 'capa') {
      const f = await google.api('GET', `/files/${encodeURIComponent(a.id)}?fields=thumbnailLink&supportsAllDrives=true`).catch(() => ({}));
      if (f.thumbnailLink) r2 = await fetch(f.thumbnailLink.replace(/=s\d+$/, '=s1200'), { headers: auth }).catch(() => null);
      if ((!r2 || !r2.ok) && /^image\//.test(a.tipo || '')) r2 = await fetch(`${DRIVE}/files/${encodeURIComponent(a.id)}?alt=media&supportsAllDrives=true`, { headers: auth });
      if (!r2 || !r2.ok) throw falha(404, 'O Drive ainda está processando a prévia.');
      res.set({ 'Content-Type': r2.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'private, max-age=3600' });
    } else {
      const cab = { ...auth, ...(req.headers.range ? { Range: req.headers.range } : {}) };
      r2 = await fetch(`${DRIVE}/files/${encodeURIComponent(a.id)}?alt=media&supportsAllDrives=true`, { headers: cab });
      if (!r2.ok && r2.status !== 206) throw falha(502, 'O Google Drive não entregou o arquivo.');
      res.status(r2.status);
      for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) { const v = r2.headers.get(k); if (v) res.set(k, v); }
    }
    Readable.fromWeb(r2.body).on('error', () => res.destroy()).pipe(res);
  }));

  // Painel administrativo: visao global, tipos, times e vinculo dos usuarios.
  r.get('/tasky/admin', autenticar, soAdmin, envolve(async (req, res) => {
    res.json({ times: T().times, tipos: T().tipos, usuarios: U().usuarios.filter((u) => u.ativo !== false).map(membro),
      tarefas: T().tarefas.filter((t) => !t.excluido_em).map((t) => publico(t, req.usuario, false)), raiz_id: T().raiz_id,
      raiz_url: `https://drive.google.com/drive/folders/${T().raiz_id}`,
      cadastros: T().cadastros.map(({ senha, senha_v, ...c }) => c) });
  }));
  r.post('/tasky/admin/cadastros/:id/aprovar', autenticar, soAdmin, envolve(async (req, res) => {
    const i = T().cadastros.findIndex((c) => c.id === req.params.id);
    const c = T().cadastros[i];
    if (!c) throw falha(404, 'Cadastro não encontrado.');
    const equipe = texto((req.body || {}).equipe, 80);
    if (!timePorId(equipe)) throw falha(400, 'Escolha o time da pessoa.');
    if (U().usuarios.some((u) => u.usuario === c.usuario || u.nome.toLocaleLowerCase('pt-BR') === c.nome.toLocaleLowerCase('pt-BR'))) throw falha(409, 'Já existe uma conta com esse nome.');
    const u = { id: novoId('u_'), nome: c.nome, usuario: c.usuario, senha: c.senha, senha_v: c.senha_v || null, admin: false, marketing: false,
      ativo: true, equipe, projetos: [], criado_em: agora() };
    U().usuarios.push(u); T().cadastros.splice(i, 1);
    try { await Promise.all([lojaUsuarios.salvar(), loja.salvar()]); } catch (e) {     // não gravou: volta a ficar pendente
      U().usuarios.splice(U().usuarios.indexOf(u), 1); T().cadastros.push(c);
      throw e;
    }
    publicar('cadastro_aprovado');
    res.json({ usuario: membro(u) });
  }));
  r.delete('/tasky/admin/cadastros/:id', autenticar, soAdmin, envolve(async (req, res) => {
    const i = T().cadastros.findIndex((c) => c.id === req.params.id);
    if (i < 0) throw falha(404, 'Cadastro não encontrado.');
    T().cadastros.splice(i, 1); await loja.salvar(); publicar('cadastro_recusado'); res.json({ ok: true });
  }));
  // Dados de entrada: só saem daqui quando um administrador abre a janela.
  const acesso = (u) => ({ id: u.id, nome: u.nome, usuario: u.usuario, equipe: u.equipe || null, admin: !!u.admin, senha: verSenha(u) });
  r.get('/tasky/admin/acessos', autenticar, soAdmin, envolve(async (req, res) => {
    const id = texto(req.query.usuario, 80), equipe = texto(req.query.equipe, 80);
    if (!id && !equipe) throw falha(400, 'Escolha uma pessoa ou um time.');
    res.json({ acessos: U().usuarios.filter((u) => u.ativo !== false && (id ? u.id === id : u.equipe === equipe))
      .sort((a, b) => a.nome.localeCompare(b.nome, 'pt')).map(acesso) });
  }));
  r.post('/tasky/admin/usuarios', autenticar, soAdmin, envolve(async (req, res) => {
    const b = req.body || {}, nome = texto(b.nome, 80), equipe = texto(b.equipe, 80), senha = String(b.senha || '') || senhaNova();
    if (nome.length < 2) throw falha(400, 'Informe o nome da pessoa.');
    if (!timePorId(equipe)) throw falha(400, 'Escolha o time da pessoa.');
    if (senha.length < 6) throw falha(400, 'A senha precisa de pelo menos 6 caracteres.');
    const igual = (x) => x.nome.toLocaleLowerCase('pt-BR') === nome.toLocaleLowerCase('pt-BR');
    if (U().usuarios.some(igual)) throw falha(409, 'Já existe uma conta com esse nome.');
    if (T().cadastros.some(igual)) throw falha(409, 'Essa pessoa já pediu acesso. Aprove em Cadastros pendentes.');
    const u = { id: novoId('u_'), nome, usuario: apelidoLivre(nome), ...definirSenha({}, senha), admin: false, marketing: false,
      ativo: true, equipe, projetos: [], criado_em: agora() };
    U().usuarios.push(u);
    try { await lojaUsuarios.salvar(); } catch (e) { U().usuarios.splice(U().usuarios.indexOf(u), 1); throw e; }
    publicar('usuarios'); res.json({ usuario: membro(u), acesso: acesso(u) });
  }));
  // Sem senha no pedido, sorteia uma. A pessoa entra de novo no Tasky e no FramePlus.
  r.post('/tasky/admin/usuarios/:id/senha', autenticar, soAdmin, envolve(async (req, res) => {
    const u = usuarioPorId(req.params.id); if (!u) throw falha(404, 'Usuário não encontrado.');
    const senha = String((req.body || {}).senha || '') || senhaNova();
    if (senha.length < 6) throw falha(400, 'A senha precisa de pelo menos 6 caracteres.');
    const antes = { senha: u.senha, senha_v: u.senha_v }, sessoes = U().sessoes, fora = {};
    definirSenha(u, senha);
    for (const [k, s] of Object.entries(sessoes)) if (s.usuario_id === u.id && k !== req.tokenHash) { fora[k] = s; delete sessoes[k]; }
    try { await lojaUsuarios.salvar(); } catch (e) { Object.assign(u, antes); Object.assign(sessoes, fora); throw e; }
    res.json({ acesso: acesso(u) });
  }));
  r.put('/tasky/admin/usuarios/:id', autenticar, soAdmin, envolve(async (req, res) => {
    const u = usuarioPorId(req.params.id); if (!u) throw falha(404, 'Usuário não encontrado.');
    const b = req.body || {};
    if (b.equipe !== undefined) { const equipe = texto(b.equipe, 80); if (equipe && !timePorId(equipe)) throw falha(400, 'Time inválido.'); u.equipe = equipe || null; }
    if (b.admin !== undefined) {
      if (u.id === req.usuario.id && !b.admin) throw falha(400, 'Você não pode tirar seu próprio acesso de administrador.');
      u.admin = !!b.admin;
    }
    if (b.ativo !== undefined) { if (u.id === req.usuario.id && !b.ativo) throw falha(400, 'Você não pode remover seu próprio acesso.'); u.ativo = !!b.ativo; }
    await lojaUsuarios.salvar(); publicar('usuarios'); res.json({ usuario: membro(u) });
  }));
  r.post('/tasky/admin/tipos', autenticar, soAdmin, envolve(async (req, res) => {
    const nome = texto((req.body || {}).nome, 120); if (nome.length < 3) throw falha(400, 'Informe o nome do tipo.');
    let id = slug(nome), n = 2; while (tipoPorId(id)) id = `${slug(nome)}-${n++}`;
    const x = { id, nome, pede_quantidade: !!(req.body || {}).pede_quantidade, ativo: true }; T().tipos.push(x); await loja.salvar(); publicar('config'); res.json({ tipo: x });
  }));
  r.put('/tasky/admin/tipos/:id', autenticar, soAdmin, envolve(async (req, res) => {
    const x = tipoPorId(req.params.id); if (!x) throw falha(404, 'Tipo não encontrado.');
    if ((req.body || {}).nome !== undefined) x.nome = texto(req.body.nome, 120) || x.nome;
    if ((req.body || {}).pede_quantidade !== undefined) x.pede_quantidade = !!req.body.pede_quantidade;
    if ((req.body || {}).ativo !== undefined) x.ativo = !!req.body.ativo;
    await loja.salvar(); publicar('config'); res.json({ tipo: x });
  }));
  r.post('/tasky/admin/times', autenticar, soAdmin, envolve(async (req, res) => {
    const nome = texto((req.body || {}).nome, 80); if (nome.length < 2) throw falha(400, 'Informe o nome do time.');
    let id = slug(nome), n = 2; while (timePorId(id)) id = `${slug(nome)}-${n++}`;
    const x = { id, nome, cor: texto((req.body || {}).cor, 20) || CORES_TIME[T().times.length % CORES_TIME.length], ordem: T().times.length }; T().times.push(x); await loja.salvar(); publicar('config'); res.json({ time: x });
  }));
  r.put('/tasky/admin/times/:id', autenticar, soAdmin, envolve(async (req, res) => {
    const x = timePorId(req.params.id); if (!x) throw falha(404, 'Time não encontrado.');
    const b = req.body || {};
    if (b.nome !== undefined) x.nome = texto(b.nome, 80) || x.nome;
    if (b.cor !== undefined && /^#[0-9a-f]{6}$/i.test(b.cor)) x.cor = b.cor;
    await loja.salvar(); publicar('config'); res.json({ time: x });
  }));
  r.put('/tasky/admin/raiz', autenticar, soAdmin, envolve(async (req, res) => {
    const link = texto((req.body || {}).link, 1000); const m = link.match(/\/folders\/([A-Za-z0-9_-]{10,})/) || link.match(/^([A-Za-z0-9_-]{10,})$/);
    if (!m) throw falha(400, 'Cole o link da pasta raiz do Google Drive.');
    const f = await google.api('GET', `/files/${m[1]}?supportsAllDrives=true&fields=id,name,mimeType,capabilities(canAddChildren)`);
    if (f.mimeType !== PASTA || (f.capabilities && f.capabilities.canAddChildren === false)) throw falha(400, 'A conta conectada precisa poder editar essa pasta.');
    T().raiz_id = f.id; T().raiz_nome = f.name; await loja.salvar(); publicar('config'); res.json({ raiz_id: f.id, raiz_url: `https://drive.google.com/drive/folders/${f.id}` });
  }));

  return {
    estado: T,
    // Resgates e transferências. O texto sai pronto daqui: um aviso novo não exige
    // versão nova do programa. Quem fez a ação não é avisado dela.
    movimentosPara(fp, visto) {
      const seq = T().mov_seq || 0, u = usuarioPorId(fp.id);
      if (!u || visto === null) return { seq, avisos: [] };
      const avisos = [];
      for (const m of T().movimentos) {
        if (m.seq <= visto || m.por_id === u.id) continue;
        const t = tarefaPorId(m.tarefa_id);
        if (!t || !podeVer(u, t)) continue;
        const nome = (id) => (usuarioPorId(id) || { nome: 'Alguém' }).nome, por = nome(m.por_id);
        const minha = t.criador_id === u.id;
        let titulo;
        if (m.tipo === 'transferida') {
          if (m.para_id === u.id) titulo = `${por} passou uma task para você`;
          else if (m.de_id === u.id) titulo = `${por} passou sua task para ${nome(m.para_id)}`;
          else if (minha || u.admin) titulo = `Task transferida para ${nome(m.para_id)}`;
          else continue;
        } else {
          if (!minha && !u.admin && u.equipe !== t.time_id) continue;
          titulo = minha ? `${por} resgatou sua task` : `${por} resgatou uma task`;
        }
        avisos.push({ seq: m.seq, tipo: m.tipo, id: t.id, slug: t.slug, codigo: t.codigo, em: m.em, titulo,
          texto: (tipoPorId(t.tipo_id) || {}).nome || 'Task',
          rodape: [t.codigo, t.cliente, (timePorId(t.time_id) || {}).nome].filter(Boolean).join(' · ') });
      }
      return { seq, avisos: avisos.slice(-50) };
    },
    avisosPara(fp, visto) {
      const u = U().usuarios.find((x) => x.id === fp.id && x.ativo !== false);
      const sequencia = T().sequencia || 0;
      if (!u) return { seq: sequencia, avisos: [] };
      const n = Number(visto) || 0;
      const avisos = T().tarefas.filter((t) => !t.excluido_em).filter((t) => {
        const seq = Number(t.seq) || Number(String(t.codigo || '').replace(/\D/g, '')) || 0;
        return seq > n && t.criador_id !== u.id && (u.admin || (u.equipe && t.time_id === u.equipe));
      }).slice(-50).map((t) => ({ origem: (timePorId((usuarioPorId(t.criador_id) || {}).equipe) || {}).nome || '',
        cor: (timePorId(t.time_id) || {}).cor || '', seq: Number(t.seq) || Number(String(t.codigo || '').replace(/\D/g, '')) || 0,
        id: t.id, slug: t.slug, codigo: t.codigo, cliente: t.cliente, tipo: (tipoPorId(t.tipo_id) || {}).nome || 'Task',
        urgencia: t.urgencia, time: (timePorId(t.time_id) || {}).nome || '', por: membro(usuarioPorId(t.criador_id) || { id: t.criador_id, nome: 'Usuário removido' }) }));
      return { seq: sequencia, avisos };
    },
  };
}

module.exports = { montarTasky };
