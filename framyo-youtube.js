// Espelho de aprovação: metadados no servidor, bytes entre desktop e provedores.
// Estado durável na loja exclusiva do Framyo. Nunca procurar/deletar por título.
'use strict';
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const API = process.env.FRAMYO_TESTE_YOUTUBE_API || 'https://www.googleapis.com/youtube/v3';
const UPLOAD = process.env.FRAMYO_TESTE_YOUTUBE_UPLOAD || 'https://www.googleapis.com/upload/youtube/v3/videos';
const OAUTH = process.env.FRAMYO_TESTE_GOOGLE_OAUTH || 'https://oauth2.googleapis.com';
const AUTH = process.env.FRAMYO_TESTE_GOOGLE_AUTORIZAR || 'https://accounts.google.com/o/oauth2/v2/auth';
const SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const EVENTS = ['file.ready', 'file.upload.completed', 'file.versioned', 'file.updated'];
const titulo = (nome, versao) => {
  const v = Math.max(1, Math.trunc(Number(versao) || 1));
  const prefixo = `(V${v}) - `, sufixo = ' - (ÚLTIMA VERSÃO)';
  const limpo = String(nome || 'Vídeo').replace(/[<>]/g, '').trim() || 'Vídeo';
  const miolo = Array.from(limpo).slice(0, Math.max(1, 100 - Array.from(prefixo + sufixo).length)).join('');
  return prefixo + miolo + sufixo;
};
const erro = (status, message) => Object.assign(new Error(message), { status });
const enc = encodeURIComponent;

function criarYoutube({ loja, fio }) {
  const D = () => loja.dados;
  const Y = () => D().youtube || (D().youtube = { registros: {}, aliases: {}, entrada: {}, revisao: [], avisos: [], aviso_seq: 0, ativo: false });
  const PERMISSAO_DELETE = Symbol('exclusao-com-comprovante');
  const avisos = new EventEmitter(); avisos.setMaxListeners(0);
  function seguranca() {
    const y = Y();
    if (!y.seguranca) y.seguranca = { versao: 2, inicio: new Date().toISOString(), chave: crypto.randomBytes(32).toString('hex'), comprovantes: {}, exclusoes: {} };
    const g = y.seguranca;
    if (g.versao !== 2 || !Number.isFinite(Date.parse(g.inicio)) || !/^[a-f0-9]{64}$/.test(g.chave || '') || !g.comprovantes || !g.exclusoes)
      throw erro(409, 'Proteção do YouTube inválida. Operação bloqueada para revisão.');
    return g;
  }
  const canonico = dados => JSON.stringify(Object.keys(dados).sort().map(k => [k, dados[k]]));
  const assinatura = dados => crypto.createHmac('sha256', seguranca().chave).update(canonico(dados)).digest('hex');
  function comprovante(ref) {
    const g = seguranca(), p = g.comprovantes[ref?.id];
    if (!p || !p.dados || typeof p.dados !== 'object' || Array.isArray(p.dados) || !/^[a-f0-9]{64}$/.test(p.assinatura || '')) throw erro(409, 'Vídeo sem comprovante próprio do FramePlus. Preservado.');
    const esperado = assinatura(p.dados);
    if (p.assinatura.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(p.assinatura), Buffer.from(esperado)))
      throw erro(409, 'Comprovante alterado. Vídeo preservado.');
    const d = p.dados;
    if (d.escopo !== g.inicio || d.id !== ref.id || d.arquivo !== ref.arquivo || d.canal !== ref.canal || d.marca !== ref.marca || d.trabalho !== ref.trabalho ||
        d.conta !== fio.conta() || d.canal !== Y().canal?.id || !(Date.parse(d.origem_criada_em) >= Date.parse(g.inicio)) ||
        !(Date.parse(d.iniciado_em) >= Date.parse(g.inicio)) || !(Date.parse(d.publicado_em) >= Date.parse(g.inicio)))
      throw erro(409, 'Comprovante fora do escopo ou vínculo divergente. Vídeo preservado.');
    return d;
  }
  function conferirProprio(v, ref) {
    const d = comprovante(ref); conferir(v, ref);
    if (v.snippet.publishedAt !== d.publicado_em || v.status?.privacyStatus !== 'unlisted')
      throw erro(409, 'Data ou privacidade da cópia mudou. Vídeo preservado.');
    return d;
  }
  let fila = Promise.resolve();
  const exclusivo = (fn) => { const p = fila.then(fn); fila = p.catch(() => {}); return p; };
  // Vários FramePlus podem estar abertos ao mesmo tempo. Uma chamada de
  // trabalho faz consultas externas e não deve formar uma fila de requests
  // atrás dela: os demais clientes recebem "ocupado" e tentam novamente.
  let trabalhoOcupado = false;
  const credenciais = () => ({ client_id: process.env.YOUTUBE_CLIENT_ID || Y().client_id || process.env.GOOGLE_CLIENT_ID || D().google?.client_id,
    client_secret: process.env.YOUTUBE_CLIENT_SECRET || Y().client_secret || process.env.GOOGLE_CLIENT_SECRET || D().google?.client_secret });
  const auth = () => Y().auth || {};
  async function trocar(params) {
    const r = await fetch(OAUTH + '/token', { method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...credenciais(), ...params }) });
    const j = await r.json();
    if (!r.ok || !j.access_token) throw erro(502, 'O Google recusou a autorização do YouTube. Reconecte o canal.');
    return j;
  }
  async function token() {
    if (!auth().refresh_token) throw erro(409, 'Conecte o canal em Admin › YouTube.');
    if (auth().access_token && auth().expira_em > Date.now() + 120000) return auth().access_token;
    const j = await trocar({ grant_type: 'refresh_token', refresh_token: auth().refresh_token });
    Object.assign(Y().auth, { access_token: j.access_token, expira_em: Date.now() + (j.expires_in || 3600) * 1000 });
    await loja.salvar();
    return j.access_token;
  }
  async function api(method, path, body, permissao) {
    method = String(method).toUpperCase();
    if (method === 'DELETE' && permissao !== PERMISSAO_DELETE)
      throw erro(409, 'Exclusão direta proibida. É obrigatória a validação completa de substituição.');
    const r = await fetch(API + path, { method, signal: AbortSignal.timeout(25000),
      headers: { Authorization: `Bearer ${await token()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const j = r.status === 204 ? {} : await r.json().catch(() => ({}));
    if (!r.ok) { if (r.status === 401) Y().auth.expira_em = 0; throw erro(r.status === 404 ? 404 : 502,
      'YouTube: ' + (j.error?.message || `resposta ${r.status}`)); }
    return j;
  }
  const chave = (id) => `${fio.conta()}:${id}`;
  const permitido = (u, p) => !!u && (u.admin || (!u.marketing && (!(u.projetos || []).length || u.projetos.includes(p))));
  function estado() {
    const y = Y(), c = credenciais();
    const ativos = Object.values(y.registros).filter(r => !r.arquivado && !r.pausado &&
      (r.pendente || r.upload || r.anteriores.length || (r.atual && !r.atual.processado)));
    const idsAtivos = new Set(ativos.map(r => r.id));
    const entradasSoltas = Object.values(y.entrada).filter(e => !idsAtivos.has(y.aliases[chave(e.arquivo)]));
    return { inicio_escopo: seguranca().inicio, politica_exclusao: 2, comprovante_formato: 'hmac-sha256-canonico-v1', conectado: !!auth().refresh_token, credencial: !!(c.client_id && c.client_secret), ativo: !!y.ativo,
      troca_canal_segura: 1, destino_id: y.destino_id || null, canais_arquivados: (y.historico_canais || []).length,
      canal: y.canal ? { id: y.canal.id, nome: y.canal.nome } : null, ultimo_trabalhador: y.ultimo_trabalhador || null,
      erros_entrada: Object.values(y.entrada).filter(e => e.erro).map(e => ({ arquivo: e.arquivo, erro: e.erro })),
      revisoes: (y.revisao || []).slice(-30), revisoes_total: (y.revisao || []).length,
      pendentes: entradasSoltas.length + ativos.length,
      enviando: ativos.filter(r => !!r.upload).length,
      aguardando: entradasSoltas.length + ativos.filter(r => !r.upload).length,
      registros: Object.values(y.registros).filter(r => !r.arquivado).map(r => ({ id: r.id, nome: r.desejado?.nome, versao: r.desejado?.versao,
        url: r.atual ? `https://youtu.be/${r.atual.id}` : null, sincronizado: !!r.atual?.processado && r.atual.arquivo === r.desejado?.arquivo && !r.upload && !r.anteriores.length,
        erro: r.erro || null, limpeza_pendente: r.anteriores.length, enviando: !!r.upload, projeto: r.projeto })) };
  }
  function avisosPara(u, visto) {
    const y = Y(), seq = Number(y.aviso_seq) || 0;
    if (visto == null) return { seq, avisos: [] };
    return { seq, avisos: (y.avisos || []).filter(a => a.seq > visto && permitido(u, a.projeto)).slice(-30) };
  }
  async function ativarCanal(canal, novaAuth, pending) {
    const y = Y(), destino = pending.canal_esperado || y.destino_id;
    if (destino && canal.id !== destino) throw erro(409, 'O canal autorizado não corresponde ao destino escolhido. Sincronização preservada e não ativada.');
    if (pending.canal_esperado && (y.canal?.id || null) !== pending.canal_origem)
      throw erro(409, 'O canal mudou durante a autorização. Inicie a conexão novamente.');
    const mudou = y.canal && y.canal.id !== canal.id;
    if (mudou && !pending.canal_esperado && Object.keys(y.registros).length)
      throw erro(409, 'Há vídeos vinculados ao canal anterior. Escolha explicitamente o novo destino.');
    if (mudou && (y.ativo || Object.values(y.registros).some(r => r.upload?.lease?.ate > Date.now())))
      throw erro(409, 'Pause os envios e aguarde o trabalhador antes de trocar o canal.');
    const anterior = structuredClone(y);
    try {
      if (mudou) {
        seguranca();
        const arquivo = { em: new Date().toISOString(), canal: y.canal, registros: y.registros,
          aliases: y.aliases, entrada: y.entrada, origens: y.origens || {}, seguranca: y.seguranca };
        y.historico_canais = [...(y.historico_canais || []), structuredClone(arquivo)];
        // Novo destino recebe somente fontes criadas após esta ativação.
        // Histórico e pendências anteriores ficam arquivados, sem reenvio.
        y.registros = {}; y.aliases = {}; y.entrada = {}; y.origens = {};
        y.seguranca = { versao: 2, inicio: new Date().toISOString(), chave: crypto.randomBytes(32).toString('hex'), comprovantes: {}, exclusoes: {} };
        delete y.ultimo_trabalhador;
      }
      y.canal = { id: canal.id, nome: canal.snippet.title, uploads: canal.contentDetails.relatedPlaylists.uploads };
      y.destino_id = destino || canal.id; y.auth = novaAuth; y.ativo = true;
      await loja.salvar();
      avisos.emit("canal");
    } catch (ex) { D().youtube = anterior; throw ex; }
  }
  function origemAutorizada(id) {
    const y = Y(), k = chave(id);
    if (y.origens?.[k] || y.manuais?.[k]) return true;
    // Compatibilidade com uploads concluídos pelo FramePlus antes desta regra.
    return (D().envios || []).some(e => e.arquivo_id === String(id));
  }
  async function autorizar(id, dados = {}) {
    if (!id) return;
    const y = Y(), origens = y.origens || (y.origens = {}), k = chave(id);
    origens[k] = { arquivo: String(id), conta: fio.conta(), via: 'frameplus',
      usuario_id: dados.usuario_id || null, em: dados.em || new Date().toISOString() };
    if (y.ativo) y.entrada[k] = { arquivo: String(id), conta: fio.conta(), em: Date.now(), tentar_em: Date.now() };
    await loja.salvar();
    avisos.emit('trabalho');
  }
  async function enfileirar(id) {
    if (!Y().ativo || !id || !origemAutorizada(id)) return;
    // Inserção simples e idempotente; não espera pelas consultas externas do
    // trabalhador. salvar() já serializa as gravações no banco.
    Y().entrada[chave(id)] = { arquivo: String(id), conta: fio.conta(), em: Date.now(), tentar_em: Date.now() };
    await loja.salvar();
    avisos.emit("trabalho");                  // acorda na hora o FramePlus que está esperando tarefa
  }
  // Nova tentativa logo, e mais espaçada se o problema persistir: 3, 6, 12, 24, 48, 60 s.
  const recuo = (x) => Math.min(60000, 3000 * 2 ** Math.min(5, (x.falhas = (x.falhas || 0) + 1) - 1));
  // Quando vale a pena olhar a fila de novo (para a espera longa do trabalhador).
  function proximaTentativa() {
    const y = Y(), agora = Date.now();
    const datas = [...Object.values(y.entrada).map(e => e.tentar_em || 0),
      ...Object.values(y.registros).filter(r => !r.arquivado && !r.pausado &&
        (r.pendente || r.upload || r.anteriores.length || (r.atual && !r.atual.processado))).map(r => r.tentar_em || 0)];
    return datas.length ? Math.max(0, Math.min(...datas) - agora) : Infinity;
  }
  async function descrever(id) {
    const prefix = `/accounts/${enc(fio.conta())}`;
    let f, stack = null;
    try { f = (await fio.api('GET', `${prefix}/files/${enc(id)}?include=media_links.original`)).data; }
    catch (ex) {
      // file.versioned pode informar o ID da pilha, em vez do arquivo novo.
      if (![400, 404, 422].includes(ex.status)) throw ex;
      try { stack = (await fio.api('GET', `${prefix}/version_stacks/${enc(id)}`)).data; }
      catch { throw ex; }
      if (!stack?.head_version?.id) throw erro(409, 'Aguardando a pilha do Frame.io estabilizar.');
      f = (await fio.api('GET', `${prefix}/files/${enc(stack.head_version.id)}?include=media_links.original`)).data;
    }
    if (!f || !(/^video\//.test(f.media_type || '') || /\.(mp4|mov|mxf|m4v|avi|mkv|webm)$/i.test(f.name || ''))) return null;
    let filhos = [f];
    if (!stack && f.parent_id) {
      try { stack = (await fio.api('GET', `${prefix}/version_stacks/${enc(f.parent_id)}`)).data; }
      // Em arquivo avulso, parent_id é a pasta. O Frame.io pode responder 400,
      // 404 ou 422 ao consultar essa pasta como pilha; todos significam "sem pilha".
      catch (e) { if (![400, 404, 422].includes(e.status)) throw e; }
    }
    if (stack) {
      filhos = (await fio.tudo(`${prefix}/version_stacks/${enc(stack.id)}/children`)).filter(x => x.type === 'file')
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      const ordem = (D().ordem_pilhas || {})[stack.id];
      if (ordem) { const pos = new Map(ordem.map((x, i) => [x, i])); filhos = filhos.map((x, i) => [x, pos.has(x.id) ? pos.get(x.id) : ordem.length + i]).sort((a, b) => a[1] - b[1]).map(p => p[0]); }
      const head = stack.head_version?.id;
      if (!head || !filhos.some(x => x.id === head)) throw erro(409, 'Aguardando a pilha do Frame.io estabilizar.');
      if (f.id !== head) f = (await fio.api('GET', `${prefix}/files/${enc(head)}?include=media_links.original`)).data;
    }
    const numero = filhos.findIndex(x => x.id === f.id) + 1;
    if (!numero) throw erro(409, 'Versão ainda ausente da pilha.');
    return { arquivo: f.id, entidade: stack?.id || f.id, conta: fio.conta(), projeto: f.project_id,
      nome: f.name, criado_em: f.created_at, pilha: stack?.id || null, versao: numero, tamanho: Number(f.file_size), tipo: f.media_type || 'application/octet-stream',
      fonte: f.media_links?.original?.download_url || f.media_links?.original?.url || f.media_links?.original?.inline_url,
      aliases: [stack?.id, ...filhos.map(x => x.id)].filter(Boolean) };
  }
  async function registrar(id) {
    const d = await descrever(id);
    if (!d) return null;
    // Vídeo de antes do início do espelho só entra se alguém pediu ("Gerar link do YouTube").
    const manual = d.aliases.some(a => Y().manuais?.[chave(a)]);
    if (!manual && !(Date.parse(d.criado_em) >= Date.parse(seguranca().inicio))) return null;
    const y = Y(), ids = [...new Set(d.aliases.map(a => y.aliases[chave(a)]).filter(Boolean))];
    if (ids.length > 1 || ids.some(id => !y.registros[id] || y.registros[id].desejado?.pilha && y.registros[id].desejado.pilha !== d.pilha))
      throw erro(409, 'Arquivos de vínculos diferentes foram reunidos. Sincronização bloqueada para revisão; nenhum vídeo será apagado.');
    // A entidade do stack tem precedência; arquivos avulsos migrados viram aliases.
    let r = ids.includes(y.aliases[chave(d.entidade)]) ? y.registros[y.aliases[chave(d.entidade)]] : y.registros[ids[0]];
    if (!r) { r = { id: crypto.randomUUID(), conta: d.conta, anteriores: [] }; y.registros[r.id] = r; }
    if (ids.filter(x => x !== r.id).some(id => y.registros[id].upload || r.upload))
      throw erro(409, 'Aguardando o envio anterior antes de reunir as versões.');
    for (const a of d.aliases) y.aliases[chave(a)] = r.id;
    const { fonte, aliases, ...persistente } = d; // links de origem temporários nunca persistidos
    const anterior = r.desejado;
    delete r.pausado; // um evento posterior a "Limpar fila" reativa somente este vínculo
    const mudouTitulo = !!anterior && anterior.arquivo === persistente.arquivo &&
      (anterior.nome !== persistente.nome || anterior.versao !== persistente.versao);
    r.pendente = r.pendente || !anterior || JSON.stringify(anterior) !== JSON.stringify(persistente);
    if (mudouTitulo) r.titulo_pendente = true;
    r.desejado = persistente; r.projeto = d.projeto;
    if (manual) r.manual = true;
    await loja.salvar();
    return { r, d };
  }
  const marca = (r) => `framyo:${r.id}`;
  async function video(id) { return (await api('GET', `/videos?part=snippet,status,processingDetails&id=${enc(id)}`)).items?.[0]; }
  function conferir(v, ref) {
    if (!v || v.id !== ref.id || v.snippet?.channelId !== ref.canal || !v.snippet?.tags?.includes(ref.marca)
        || !v.snippet.tags.includes(ref.trabalho)) throw erro(409, 'Vínculo do vídeo não confere. Exclusão bloqueada para revisão.');
  }
  function pronto(v) { return v.status?.privacyStatus === 'unlisted' && (v.processingDetails?.processingStatus === 'succeeded' || v.status?.uploadStatus === 'processed'); }
  async function limpar(r, videoConfirmado = null) {
    if (!r.atual || r.atual.arquivo !== r.desejado.arquivo) return;
    const v = videoConfirmado || await video(r.atual.id); conferirProprio(v, r.atual);
    if (!pronto(v)) {
      if (['failed','rejected','deleted'].includes(v.status?.uploadStatus) || ['failed','terminated'].includes(v.processingDetails?.processingStatus))
        throw erro(409, 'A nova cópia falhou no processamento do YouTube. A anterior foi preservada.');
      return;
    }
    r.atual.processado = true;
    await loja.salvar();
    for (const anterior of [...r.anteriores]) {
      if (anterior.id === r.atual.id) throw erro(409, 'O vídeo atual não pode ser apagado.');
      if (anterior.canal !== Y().canal.id) throw erro(409, 'O vídeo anterior pertence a outro canal.');
      // Comprovantes dos dois lados são obrigatórios, inclusive quando o antigo sumiu.
      const anteriorProprio = comprovante(anterior), novoProprio = comprovante(r.atual);
      if (anteriorProprio.arquivo === novoProprio.arquivo)
        throw erro(409, 'Reenvio do mesmo arquivo não é nova versão. Cópia anterior preservada.');
      const old = await video(anterior.id);
      if (old) await excluirSubstituida(r, anterior, old);
      r.anteriores = r.anteriores.filter(x => x.id !== anterior.id);
      await loja.salvar();
    }
  }
  async function excluirSubstituida(r, anterior, old) {
    const a = conferirProprio(old, anterior), n = comprovante(r.atual);
    if (!Y().ativo || !auth().refresh_token || a.id === n.id || a.arquivo === n.arquivo || a.conta !== n.conta || a.projeto !== n.projeto)
      throw erro(409, 'Substituição não comprovada. Vídeo anterior preservado.');
    const atual = await descrever(n.arquivo);
    if (!atual || !atual.pilha || atual.arquivo !== n.arquivo || atual.pilha !== r.desejado.pilha || atual.projeto !== n.projeto ||
        !atual.aliases.includes(a.arquivo) || a.pilha && a.pilha !== atual.pilha || n.pilha && n.pilha !== atual.pilha)
      throw erro(409, 'O Frame.io não confirma a mesma pilha e sua versão atual. Vídeo anterior preservado.');
    const prefix = `/accounts/${enc(fio.conta())}`;
    const anteriorFonte = (await fio.api('GET', `${prefix}/files/${enc(a.arquivo)}`)).data;
    if (!anteriorFonte || anteriorFonte.parent_id !== atual.pilha || anteriorFonte.project_id !== a.projeto ||
        anteriorFonte.created_at !== a.origem_criada_em || atual.criado_em !== n.origem_criada_em ||
        !(Date.parse(atual.criado_em) > Date.parse(anteriorFonte.created_at)))
      throw erro(409, 'Origem ou ordem das versões divergente. Vídeo anterior preservado.');
    const newVideo = await video(n.id); conferirProprio(newVideo, r.atual);
    if (!pronto(newVideo)) throw erro(409, 'Nova cópia ainda não está pronta. Vídeo anterior preservado.');
    // Persistir a decisão antes do único caminho que possui a capacidade privada de DELETE.
    const g = seguranca();
    g.exclusoes[a.id] = { anterior: a.id, nova: n.id, arquivo_anterior: a.arquivo, arquivo_novo: n.arquivo,
      pilha: atual.pilha, em: new Date().toISOString(), estado: 'validada' };
    await loja.salvar();
    await api('DELETE', `/videos?id=${enc(a.id)}`, undefined, PERMISSAO_DELETE);
    g.exclusoes[a.id].estado = 'excluida'; await loja.salvar();
  }
  async function renomear(r) {
    if (!r.titulo_pendente || !r.atual || r.atual.arquivo !== r.desejado.arquivo) return;
    const nome = titulo(r.desejado.nome, r.desejado.versao);
    if (r.atual.titulo === nome) { delete r.titulo_pendente; return; }
    const v = await video(r.atual.id); conferirProprio(v, r.atual);
    const snippet = Object.fromEntries(['title','description','tags','categoryId','defaultLanguage']
      .filter(k => v.snippet[k] !== undefined).map(k => [k, v.snippet[k]]));
    snippet.title = nome;
    await api('PUT', '/videos?part=snippet', { id: v.id, snippet });
    r.atual.titulo = nome; delete r.titulo_pendente;
    await loja.salvar();
  }

  function migrarTitulosAntigos(y) {
    if ((Number(y.titulo_politica) || 0) >= 2) return false;
    y.titulo_politica = 2;
    for (const r of Object.values(y.registros || {})) {
      delete r.titulo_pendente;
      // A nova convenção vale para próximos envios/renomeações. Não
      // transforme toda a biblioteca histórica numa fila apenas para retitular.
      if (r.atual?.processado && r.atual.arquivo === r.desejado?.arquivo && !r.upload && !r.anteriores?.length)
        r.pendente = false;
    }
    return true;
  }
  function sessaoValida(url) {
    const u = new URL(url);
    const teste = process.env.FRAMYO_TESTE_YOUTUBE_UPLOAD;
    return teste ? u.origin === new URL(teste).origin : u.protocol === 'https:' && (u.hostname === 'www.googleapis.com' || u.hostname.endsWith('.googleapis.com'));
  }
  async function situacao(up) {
    if (!sessaoValida(up.sessao)) throw erro(409, 'Endereço da sessão inválido.');
    const r = await fetch(up.sessao, { method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(25000),
      headers: { 'Content-Length': '0', 'Content-Range': `bytes */${up.tamanho}` } });
    if (r.status === 308) return { offset: Number(/-(\d+)$/.exec(r.headers.get('range') || '')?.[1] ?? -1) + 1 };
    if (r.ok) { const j = await r.json(); if (j.id) return { id: j.id }; }
    // Não criar outra sessão às cegas: a última parte pode ter sido recebida.
    throw erro(409, 'Não foi possível confirmar a sessão do YouTube. Use “Recuperar envio” antes de reenviar.');
  }
  async function concluir(r, up, id) {
    const ref = { id, arquivo: up.arquivo, canal: up.canal, marca: marca(r), trabalho: `framyo-job:${up.id}`, titulo: up.titulo };
    const g = seguranca();
    if (up.substitui && (!r.atual || r.atual.id !== up.substitui.id || r.atual.arquivo !== up.substitui.arquivo ||
        `https://youtu.be/${r.atual.id}` !== up.substitui.url))
      throw erro(409, 'O link anterior do YouTube mudou durante o envio. A versão anterior foi preservada para revisão.');
    if (up.protocolo !== 2 || !up.origem || !(Date.parse(up.iniciado_em) >= Date.parse(g.inicio)) ||
        (!up.manual && !(Date.parse(up.origem.criado_em) >= Date.parse(g.inicio))) || !up.sessao || !sessaoValida(up.sessao))
      throw erro(409, 'Upload sem origem e sessão próprias verificáveis. Nenhum vínculo foi adotado.');
    const v = await video(id); conferir(v, ref);
    if (!(Date.parse(v.snippet?.publishedAt) >= Date.parse(g.inicio)) ||
        !(Date.parse(v.snippet?.publishedAt) >= Math.floor(Date.parse(up.iniciado_em) / 1000) * 1000))
      throw erro(409, 'Vídeo anterior à sessão de upload. Vínculo recusado.');
    if (v.status?.privacyStatus !== 'unlisted') throw erro(409, 'O YouTube não confirmou a visibilidade não listada. A cópia anterior foi preservada.');
    // A propriedade nasce SOMENTE da resposta da sessão Google iniciada pelo servidor.
    const dados = { escopo: g.inicio, id, arquivo: up.arquivo, canal: up.canal, marca: ref.marca, trabalho: ref.trabalho,
      conta: up.origem.conta, projeto: up.origem.projeto, pilha: up.origem.pilha, origem_criada_em: up.origem.criado_em,
      iniciado_em: up.iniciado_em, publicado_em: v.snippet.publishedAt,
      sessao_hash: crypto.createHash('sha256').update(up.sessao).digest('hex') };
    if (g.comprovantes[id]) {
      const existente = comprovante(ref);
      if (canonico(existente) !== canonico(dados)) throw erro(409, 'ID já registrado em outro upload. Vínculo recusado.');
    } else g.comprovantes[id] = { dados, assinatura: assinatura(dados) };
    await loja.salvar();
    if (r.atual && r.atual.id !== id) r.anteriores.push(r.atual);
    const arquivoAnterior = r.atual?.arquivo;
    r.atual = ref; delete r.upload; delete r.erro; delete r.titulo_pendente;
    r.falhas = 0;
    const y = Y();
    if (!(y.avisos || (y.avisos = [])).some(a => a.video_id === id)) {
      y.aviso_seq = (Number(y.aviso_seq) || 0) + 1;
      y.avisos.push({ seq: y.aviso_seq, video_id: id, arquivo: up.arquivo, projeto: r.projeto,
        nome: r.desejado?.nome || up.titulo, versao: r.desejado?.versao || null,
        url: `https://youtu.be/${id}`, em: new Date().toISOString() });
      if (y.avisos.length > 300) y.avisos.splice(0, y.avisos.length - 300);
    }
    await loja.salvar(); // commit da nova referência ANTES de qualquer DELETE
    avisos.emit("arquivo:" + up.arquivo);   // o link aparece no FramePlus neste instante
    if (arquivoAnterior && arquivoAnterior !== up.arquivo) avisos.emit("arquivo:" + arquivoAnterior);
    await renomear(r); await limpar(r, v);
  }
  async function recuperar(r) {
    const up = r.upload;
    if (!up) {
      if (r.atual) {
        const v = await video(r.atual.id);
        if (v) conferir(v, r.atual);
        if (!v || ['failed','rejected','deleted'].includes(v.status?.uploadStatus) || ['failed','terminated'].includes(v.processingDetails?.processingStatus)) {
          r.anteriores.push(r.atual); r.atual = null; r.pendente = true;
          await loja.salvar();
          avisos.emit("arquivo:" + r.desejado.arquivo);
        }
      }
      return;
    }
    if (up.protocolo !== 2) throw erro(409, 'Upload anterior à proteção atual. Recuperação bloqueada.');
    if (up.sessao) {
      try {
        const st = await situacao(up);
        if (st.id) return concluir(r, up, st.id);
        delete up.lease; r.tentar_em = 0; await loja.salvar(); return;
      } catch { /* sessão perdida: procurar SOMENTE pelos marcadores persistidos */ }
    }
    throw erro(409, 'Sessão de upload não confirmada. Recuperação por busca no canal desativada; revisão manual necessária. Nenhum vídeo será adotado ou apagado.');
  }

  async function trabalhar(u) {
    if (trabalhoOcupado) return { ocupado: true };
    trabalhoOcupado = true;
    try { return await exclusivo(async () => {
      const y = Y();
      if (!y.ativo || !auth().refresh_token || !permitido(u, null) && !(u.projetos || []).length) return {};
      if (u.marketing && !u.admin) throw erro(403, 'Marketing não pode sincronizar vídeos.');
      if (migrarTitulosAntigos(y)) await loja.salvar();
      y.ultimo_trabalhador = new Date().toISOString();
      let registradoAgora = null;
      for (const [key, e] of Object.entries(y.entrada).filter(([, e]) => e.conta === fio.conta() && e.tentar_em <= Date.now()).slice(0, 1)) {
        if (e.conta !== fio.conta() || e.tentar_em > Date.now()) continue;
        try { registradoAgora = await registrar(e.arquivo); delete y.entrada[key]; }
        catch (ex) {
          // Webhooks podem chegar depois que a versão já foi removida. Não há
          // nada para enviar e repetir para sempre só congestiona a fila.
          if (ex.status === 404) delete y.entrada[key];
          else if (ex.status === 409 && ex.message.startsWith('Arquivos de vínculos diferentes foram reunidos.')) {
            const revisao = y.revisao || (y.revisao = []);
            if (!revisao.some(x => x.arquivo === e.arquivo)) revisao.push({ arquivo: e.arquivo, erro: ex.message, em: new Date().toISOString() });
            if (revisao.length > 200) revisao.splice(0, revisao.length - 200);
            delete y.entrada[key];
          }
          else { e.erro = ex.message; e.tentar_em = Date.now() + recuo(e); }
        }
        await loja.salvar();
      }
      let verificados = 0;
      for (const r of Object.values(y.registros)) {
        if (r.arquivado || r.pausado) continue;
        if (r.conta !== fio.conta() || !permitido(u, r.projeto) || r.tentar_em > Date.now() || (!r.pendente && !r.upload && !r.anteriores.length && (!r.atual || r.atual.processado))) continue;
        // Uma requisição trata no máximo um vínculo. Assim uma fila grande não
        // vira uma única resposta longa sujeita a timeout no proxy.
        if (++verificados > 1) break;
        try {
          if (r.upload?.lease && r.upload.lease.ate > Date.now()) continue;
          // Atualiza a origem antes de retomar, inclusive renomeações feitas no site.
          // Numa pilha, consulte a entidade estável. A versão que era cabeça
          // pode já ter sido removida, enquanto a pilha continua com uma nova.
          // O evento recém-lido já descreveu este mesmo vínculo; não repita as
          // chamadas ao Frame.io na sequência.
          const item = registradoAgora?.r === r ? registradoAgora : await registrar(r.desejado.pilha || r.desejado.arquivo);
          if (!item) continue;
          const d = item.d;
          if (r.atual && r.atual.arquivo !== d.arquivo && !(Date.parse(d.criado_em) > Date.parse(comprovante(r.atual).origem_criada_em)))
            throw erro(409, 'A cabeça da pilha voltou a uma versão anterior. Novo envio e exclusões bloqueados.');
          if (r.atual?.arquivo === d.arquivo && !r.upload) {
            await renomear(r); await limpar(r); delete r.erro; r.pendente = !r.atual.processado || !!r.anteriores.length; await loja.salvar(); r.tentar_em = Date.now() + recuo(r); continue;
          }
          if (r.upload && r.upload.protocolo !== 2) throw erro(409, 'Upload anterior à proteção atual. Retomada bloqueada.');
          if (!r.upload) {
            if (!d.fonte || !(d.tamanho > 0)) throw erro(409, 'Aguardando original disponível no Frame.io.');
            r.upload = { id: crypto.randomUUID(), arquivo: d.arquivo, tamanho: d.tamanho, tipo: d.tipo,
              protocolo: 2, iniciado_em: new Date().toISOString(), manual: !!r.manual,
              origem: { conta: d.conta, projeto: d.projeto, pilha: d.pilha, criado_em: d.criado_em },
              titulo: titulo(d.nome, d.versao), canal: y.canal.id,
              // A substituição nasce do link já vinculado à pilha no FramePlus, nunca de busca por título no canal.
              substitui: r.atual ? { id: r.atual.id, arquivo: r.atual.arquivo, url: `https://youtu.be/${r.atual.id}` } : null };
            await loja.salvar();
          }
          const up = r.upload;
          if (!up.sessao) {
            const resp = await fetch(UPLOAD + '?uploadType=resumable&part=snippet,status&notifySubscribers=false', {
              method: 'POST', signal: AbortSignal.timeout(25000), headers: { Authorization: `Bearer ${await token()}`,
                'Content-Type': 'application/json', 'X-Upload-Content-Length': String(up.tamanho), 'X-Upload-Content-Type': up.tipo },
              body: JSON.stringify({ snippet: { title: up.titulo, categoryId: '22', tags: [marca(r), `framyo-job:${up.id}`] },
                status: { privacyStatus: 'unlisted' } }) });
            if (!resp.ok || !resp.headers.get('location')) throw erro(502, 'YouTube não iniciou o envio. Confira o canal e a quota.');
            up.sessao = resp.headers.get('location');
            if (!sessaoValida(up.sessao)) throw erro(502, 'YouTube devolveu uma sessão inválida.');
            await loja.salvar();
          }
          const st = await situacao(up);
          if (st.id) { await concluir(r, up, st.id); continue; }
          // A versão em trânsito pode já ser antiga: sua fonte deve ser a original.
          let source;
          try { source = up.arquivo === d.arquivo ? d : await descreverArquivo(up.arquivo); }
          catch (ex) {
            // A versão seguinte pode ter substituído/removido a origem enquanto
            // a sessão antiga ainda estava incompleta. A sessão é abandonada,
            // mas nenhum vídeo do YouTube é adotado ou excluído às cegas.
            if (ex.status !== 404 || up.arquivo === d.arquivo) throw ex;
            delete r.upload; delete r.erro; r.pendente = true; r.tentar_em = 0;
            await loja.salvar(); avisos.emit('trabalho'); continue;
          }
          if (!source.fonte) throw erro(409, 'Original ainda indisponível para retomada.');
          up.lease = { id: crypto.randomUUID(), usuario: u.id, ate: Date.now() + 600000 };
          delete r.erro;
          await loja.salvar();
          r.falhas = 0;
          return { tarefa: { registro: r.id, trabalho: up.id, lease: up.lease.id, sessao: up.sessao, fonte: source.fonte,
            tamanho: up.tamanho, tipo: up.tipo, offset: st.offset } };
        } catch (ex) {
          if (ex.status === 404 && r.atual && !r.upload && !r.anteriores.length) {
            const revisao = y.revisao || (y.revisao = []);
            if (!revisao.some(x => x.arquivo === r.desejado.arquivo)) revisao.push({ arquivo: r.desejado.arquivo,
              erro: 'A origem foi removida do Frame.io. O link existente do YouTube foi preservado e saiu da fila.', em: new Date().toISOString() });
            if (revisao.length > 200) revisao.splice(0, revisao.length - 200);
            r.arquivado = true; r.pendente = false; delete r.erro; delete r.tentar_em;
          } else { r.erro = ex.message; r.tentar_em = Date.now() + recuo(r); }
          await loja.salvar();
        }
      }
      return {};
    }); } finally { trabalhoOcupado = false; }
  }

  async function limparFila() {
    return exclusivo(async () => {
      const y = Y();
      const entradas = Object.keys(y.entrada).length;
      let cancelados = 0;
      y.entrada = {};
      for (const r of Object.values(y.registros)) {
        const ativo = r.pendente || r.upload || r.anteriores.length || (r.atual && !r.atual.processado);
        if (!ativo) continue;
        cancelados++;
        // Cancela só o trabalho pendente. Links e vídeos já confirmados são
        // preservados; limpar a fila nunca apaga conteúdo do canal.
        r.pausado = true;
        r.pendente = false;
        r.anteriores = [];
        delete r.upload;
        delete r.erro;
        delete r.tentar_em;
        delete r.falhas;
        delete r.titulo_pendente;
      }
      await loja.salvar();
      avisos.emit('trabalho');
      return { ok: true, cancelados: entradas + cancelados };
    });
  }
  async function descreverArquivo(id) {
    const f = (await fio.api('GET', `/accounts/${enc(fio.conta())}/files/${enc(id)}?include=media_links.original`)).data;
    const ml = f?.media_links?.original;
    return { fonte: ml?.download_url || ml?.url || ml?.inline_url };
  }
  function exigirLease(u, rid, body) {
    if (!Y().ativo || !auth().refresh_token) throw erro(409, 'A sincronização foi pausada.');
    const r = Y().registros[rid], up = r?.upload;
    if (!r || !permitido(u, r.projeto) || !up || up.id !== body.trabalho || up.lease?.id !== body.lease || up.lease.usuario !== u.id || up.lease.ate < Date.now())
      throw erro(409, 'Este envio foi retomado por outro FramePlus.');
    return { r, up };
  }
  async function atualizarLease(u, rid, body) {
    return exclusivo(async () => {
      const { r, up } = exigirLease(u, rid, body);
      up.lease.ate = Date.now() + 600000;
      // quanto já foi (para a barrinha no FramePlus)
      if (Number.isFinite(Number(body.offset))) up.recebido = Math.max(0, Math.min(Number(up.tamanho) || 0, Number(body.offset)));
      if (body.concluir) {
        const st = await situacao(up);
        if (!st.id) throw erro(409, 'O YouTube ainda não confirmou todos os bytes.');
        await concluir(r, up, st.id);
      } else if (body.erro) { r.erro = 'Transferência interrompida. O FramePlus tentará retomar.'; delete up.lease; r.tentar_em = Date.now() + 30000; }
      await loja.salvar();
      return { ok: true };
    });
  }
  function linkArquivo(u, id) {
    const y = Y(), r = y.registros[y.aliases[chave(id)]];
    if (!r) return { url: null };
    if (!permitido(u, r.projeto)) throw erro(403, 'Sem acesso a este projeto.');
    // A pilha aponta para a cópia atual; uma versão antiga nunca herda o link da nova.
    return { url: r.atual?.arquivo === id ? `https://youtu.be/${r.atual.id}` : null };
  }
  // Situação de um vídeo para o menu do botão direito: link, fila, enviando (com %).
  function situacaoArquivo(u, id) {
    const y = Y(), r = y.registros[y.aliases[chave(id)]];
    if (r && !permitido(u, r.projeto)) throw erro(403, 'Sem acesso a este projeto.');
    const naEntrada = !!y.entrada[chave(id)] || (r && r.desejado && [r.desejado.arquivo, r.desejado.pilha].some(x => x && y.entrada[chave(x)]));
    const base = { ativo: !!y.ativo && !!auth().refresh_token, url: r?.atual ? `https://youtu.be/${r.atual.id}` : null,
      desatualizado: !!(r?.atual && r.desejado && r.atual.arquivo !== r.desejado.arquivo), erro: r?.erro || (naEntrada ? y.entrada[chave(id)]?.erro : null) || null };
    if (!r || r.arquivado) return { ...base, estado: naEntrada ? 'na_fila' : 'sem' };
    if (r.upload) {
      const enviando = !!(r.upload.lease && r.upload.lease.ate > Date.now());
      return { ...base, estado: enviando ? 'enviando' : 'na_fila', progresso: r.upload.tamanho ? Math.min(1, (r.upload.recebido || 0) / r.upload.tamanho) : 0 };
    }
    if (r.pendente || naEntrada) return { ...base, estado: 'na_fila' };
    if (r.atual && !r.atual.processado) return { ...base, estado: 'processando' };
    return { ...base, estado: r.atual ? 'pronto' : 'sem' };
  }
  // "Gerar link do YouTube" para um vídeo antigo (de antes do espelho começar).
  async function gerar(u, id) {
    const y = Y();
    if (!y.ativo || !auth().refresh_token) throw erro(409, 'O envio para o YouTube está desligado (Admin › YouTube).');
    if (u.marketing && !u.admin) throw erro(403, 'Marketing não envia vídeos para o YouTube.');
    const d = await descrever(id);
    if (!d) throw erro(400, 'Só vídeos vão para o YouTube.');
    if (!permitido(u, d.projeto)) throw erro(403, 'Sem acesso a este projeto.');
    return exclusivo(async () => {
      const manuais = y.manuais || (y.manuais = {}), origens = y.origens || (y.origens = {});
      for (const a of d.aliases) manuais[chave(a)] = { por: u.id, em: new Date().toISOString() };
      origens[chave(d.arquivo)] = origens[chave(d.arquivo)] || { arquivo: d.arquivo, conta: fio.conta(), via: 'manual', usuario_id: u.id, em: new Date().toISOString() };
      y.entrada[chave(d.arquivo)] = { arquivo: d.arquivo, conta: fio.conta(), em: Date.now(), tentar_em: Date.now() };
      await loja.salvar();
      avisos.emit('trabalho');
      return situacaoArquivo(u, d.arquivo);
    });
  }
  async function aguardarLink(u, id, atual, signal) {
    const primeiro = linkArquivo(u, id);
    if ((primeiro.url || '') !== atual || signal.aborted) return primeiro;
    await new Promise(resolve => {
      const evento = 'arquivo:' + id;
      let timer;
      const terminar = () => {
        clearTimeout(timer); avisos.removeListener(evento, terminar); avisos.removeListener('canal', terminar);
        signal.removeEventListener('abort', terminar); resolve();
      };
      avisos.once(evento, terminar); avisos.once('canal', terminar);
      signal.addEventListener('abort', terminar, { once: true });
      timer = setTimeout(terminar, 25000); timer.unref?.();
      if (signal.aborted) terminar();
    });
    // Revalidar projeto/arquivo após acordar; respostas nunca atravessam versões.
    return linkArquivo(u, id);
  }
  async function trabalharEsperando(u, signal, maxMs = 20000) {
    const r = await trabalhar(u);
    if (r.tarefa || signal.aborted) return r;
    const ms = Math.min(maxMs, proximaTentativa());
    if (ms > 0) {
      await new Promise(resolve => {
        let timer;
        const fim = () => { clearTimeout(timer); avisos.removeListener('trabalho', fim); signal.removeEventListener('abort', fim); resolve(); };
        avisos.once('trabalho', fim);
        signal.addEventListener('abort', fim, { once: true });
        timer = setTimeout(fim, ms); timer.unref?.();
      });
    }
    if (signal.aborted) return {};
    return { ...(await trabalhar(u)), espera: 1 };
  }
  return { Y, auth, estado, avisosPara, linkArquivo, situacaoArquivo, gerar, aguardarLink, exclusivo, credenciais, trocar, api, ativarCanal, autorizar, enfileirar, trabalhar, trabalharEsperando, atualizarLease, recuperar, registrar, limparFila,
    async mudou(id) {
      if (!origemAutorizada(id)) return;
      // Renomear/mover termina assim que a fila durável é gravada. A conversa
      // com o YouTube acontece no trabalhador e nunca prende a tela do usuário.
      await enfileirar(id);
    },
    async evento(b) { if (EVENTS.includes(b.type) && b.resource?.id && (!b.account?.id || b.account.id === fio.conta())) await enfileirar(b.resource.id); } };
}

function montarYoutube({ r, loja, fio, autenticar, soAdmin, envolve, pagina, urlPublica, registrarWebhooks }) {
  const yt = criarYoutube({ loja, fio }), retorno = urlPublica + '/api/framyo/youtube/callback';
  r.get('/youtube', autenticar, soAdmin, (req, res) => res.json({ ...yt.estado(), retorno }));
  r.get('/youtube/arquivos/:id', autenticar, envolve(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const cancelamento = new AbortController(), cancelar = () => cancelamento.abort();
    res.once('close', cancelar);
    try {
      const link = req.query.aguardar === '1'
        ? await yt.aguardarLink(req.usuario, req.params.id, String(req.query.atual || ''), cancelamento.signal)
        : yt.linkArquivo(req.usuario, req.params.id);
      if (!res.destroyed) res.json(req.query.acompanhar === '1' ? { ...link, acompanhamento: true } : link);
    } finally { res.removeListener('close', cancelar); }
  }));
  r.get('/youtube/arquivos/:id/situacao', autenticar, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(yt.situacaoArquivo(req.usuario, String(req.params.id))); }
    catch (e) { res.status(e.status || 500).json({ erro: e.message }); }
  });
  r.post('/youtube/arquivos/:id/gerar', autenticar, envolve(async (req, res) => res.json(await yt.gerar(req.usuario, String(req.params.id)))));
  r.put('/youtube/cliente', autenticar, soAdmin, envolve(async (req, res) => yt.exclusivo(async () => {
    const id = String(req.body.client_id || '').trim(), secret = String(req.body.client_secret || '').trim();
    if (!id.endsWith('.apps.googleusercontent.com') || !secret) throw erro(400, 'Preencha o Client ID e o Client Secret do Google.');
    Object.assign(yt.Y(), { client_id: id, client_secret: secret });
    await loja.salvar(); res.json({ ok: true });
  })));
  r.post('/youtube/iniciar', autenticar, soAdmin, envolve(async (req, res) => yt.exclusivo(async () => {
    if (!yt.estado().credencial) throw erro(409, 'Cadastre as credenciais Google primeiro.');
    const destino = String(req.body?.canal_id || '').trim();
    if (destino && !/^UC[A-Za-z0-9_-]{22}$/.test(destino)) throw erro(400, 'Informe o ID exato do canal YouTube.');
    if (destino && yt.Y().canal?.id !== destino && yt.Y().ativo) throw erro(409, 'Pause a sincronização antes de escolher outro canal.');
    const state = 'yt' + crypto.randomBytes(24).toString('hex');
    loja.dados.oauth_estados[state] = { youtube: true, criado_em: new Date().toISOString(), por: req.usuario.id,
      ...(destino ? { canal_esperado: destino, canal_origem: yt.Y().canal?.id || null } : {}) };
    await loja.salvar();
    res.json({ url: AUTH + '?' + new URLSearchParams({ client_id: yt.credenciais().client_id, redirect_uri: retorno,
      response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', state }) });
  })));
  r.get('/youtube/callback', envolve(async (req, res) => yt.exclusivo(async () => {
    const { state, code, error } = req.query, pending = loja.dados.oauth_estados[state];
    if (!pending?.youtube || Date.parse(pending.criado_em) < Date.now() - 600000 || !loja.dados.usuarios.some(u => u.id === pending.por && u.admin && u.ativo !== false))
      return res.status(400).send(pagina('Link expirado', 'Volte ao FramePlus e conecte o YouTube novamente.'));
    delete loja.dados.oauth_estados[state]; await loja.salvar();
    if (error || !code) return res.status(400).send(pagina('YouTube não conectado', 'A autorização foi cancelada.'));
    const j = await yt.trocar({ grant_type: 'authorization_code', code: String(code), redirect_uri: retorno });
    if (!j.refresh_token || !String(j.scope || '').split(' ').includes(SCOPE)) throw erro(409, 'Autorize o acesso de gerenciamento de vídeos do YouTube.');
    const previous = yt.Y().auth;
    const novaAuth = { access_token: j.access_token, refresh_token: j.refresh_token, expira_em: Date.now() + (j.expires_in || 3600) * 1000 };
    let canais;
    yt.Y().auth = novaAuth;
    try {
      canais = (await yt.api('GET', '/channels?part=snippet,contentDetails&mine=true')).items;
      if (canais?.length !== 1) throw erro(409, 'Selecione exatamente um canal ao autorizar.');
    } finally { if (previous === undefined) delete yt.Y().auth; else yt.Y().auth = previous; }
    await yt.ativarCanal(canais[0], novaAuth, pending);
    try { await registrarWebhooks(); }
    catch { return res.send(pagina('YouTube conectado', 'Canal autorizado. Em Admin › Frame.io, reative os avisos para receber os envios feitos no site.')); }
    res.send(pagina('YouTube conectado', 'Os novos vídeos serão enviados como não listados. Pode voltar ao FramePlus.'));
  })));
  r.post('/youtube/desconectar', autenticar, soAdmin, envolve(async (req, res) => yt.exclusivo(async () => {
    yt.Y().ativo = false; delete yt.Y().auth; await loja.salvar(); res.json({ ok: true });
  })));
  r.post('/youtube/fila/limpar', autenticar, soAdmin, envolve(async (req, res) => {
    res.json(await yt.limparFila());
  }));
  // Sem tarefa, a resposta espera (até 20 s) o próximo envio entrar na fila: o FramePlus começa a transferir na hora.
  r.post('/youtube/trabalho', autenticar, envolve(async (req, res) => {
    const controle = new AbortController();
    res.on('close', () => controle.abort());
    res.json(await yt.trabalharEsperando(req.usuario, controle.signal));
  }));
  r.post('/youtube/registros/:id/lease', autenticar, envolve(async (req, res) => res.json(await yt.atualizarLease(req.usuario, req.params.id, req.body || {}))));
  r.post('/youtube/registros/:id/recuperar', autenticar, soAdmin, envolve(async (req, res) => yt.exclusivo(async () => {
    const registro = yt.Y().registros[req.params.id];
    if (!registro) throw erro(404, 'Vídeo não encontrado.');
    if (registro.upload?.lease?.ate > Date.now()) throw erro(409, 'Há um envio em andamento. Aguarde.');
    await yt.recuperar(registro); registro.tentar_em = 0; await loja.salvar(); res.json({ ok: true });
  })));
  return yt;
}
module.exports = { montarYoutube, criarYoutube, titulo, EVENTS };
