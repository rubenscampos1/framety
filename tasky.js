(() => {
  'use strict';
  const API = '/api/framyo/tasky';
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (v, dataOnly) => v ? new Intl.DateTimeFormat('pt-BR', dataOnly ? { dateStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' }).format(/^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00`) : new Date(v)) : '—';
  // Prazo é AAAA-MM-DD, sem fuso: new Date() direto leria em UTC e mostraria o dia anterior no Brasil.
  const hojeLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const encerrada = (t) => ['concluida', 'cancelada'].includes(t.status);
  function prazoInfo(t) {
    if (!t.prazo) return { texto: 'Sem prazo', classe: 'sem' };
    if (encerrada(t)) return { texto: fmt(t.prazo, true), classe: '' };
    const dias = Math.round((new Date(`${t.prazo}T00:00:00`) - new Date(`${hojeLocal()}T00:00:00`)) / 864e5);
    if (dias < 0) return { texto: dias === -1 ? 'Atrasada 1 dia' : `Atrasada ${-dias} dias`, classe: 'atrasada' };
    if (dias === 0) return { texto: 'Hoje', classe: 'hoje' };
    if (dias === 1) return { texto: 'Amanhã', classe: 'hoje' };
    return { texto: fmt(t.prazo, true), classe: '' };
  }
  const tokenKey = 'tasky_token';
  const tokenFramePlus = location.hash.match(/(?:^#|&)frameplus_token=([^&]+)/);
  const dentroFramePlus = window.self !== window.top || !!tokenFramePlus;
  if (tokenFramePlus) {
    localStorage.setItem(tokenKey, decodeURIComponent(tokenFramePlus[1]));
    history.replaceState({}, '', location.pathname + location.search);
  }
  const raizTasky = location.hostname.toLowerCase() === 'tasky.framety.com.br' ? '' : '/tasky';
  let state = { token: localStorage.getItem(tokenKey), usuario: null, times: [], tipos: [], membros: [], tarefas: [], aba: 'painel', filtro: 'ativas', busca: '', detalhe: null, admin: null, side: false, concluidasN: 3, authMode: 'login', cadastroOk: '', cadastros_pendentes: 0, semConexao: '', visao: 'recebidas', buscaHome: '', recolhida: localStorage.getItem('tasky_lateral') === 'recolhida' };
  let streamAbort = null, streamToken = null, recargaTimer = null;

  async function api(path, opt = {}) {
    const r = await fetch(API + path, { method: opt.method || 'GET', headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}) }, body: opt.body ? JSON.stringify(opt.body) : undefined })
      .catch(() => { throw new Error(opt.method === 'POST' ? 'A conexão caiu no meio do envio. Confira se já foi registrado antes de tentar de novo.' : 'Sem conexão. Tente de novo.'); });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && !path.includes('/login')) { state.token = null; localStorage.removeItem(tokenKey); render(); }
    if (!r.ok) throw Object.assign(new Error(j.erro || j.error || 'Não foi possível concluir.'), { status: r.status });
    return j;
  }
  // Trava o botão enquanto o pedido está em andamento. A barra avança sozinha até
  // perto do fim e só completa quando o servidor confirma.
  async function enviando(btn, rotulo, fn) {
    if (!btn) return fn();
    if (btn.dataset.enviando) return;
    const original = btn.innerHTML, form = btn.form, modal = btn.closest('.modal-wrap');
    const travados = modal ? $$('[data-close]', modal) : [];
    btn.dataset.enviando = '1'; btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.classList.add('is-sending');
    btn.innerHTML = `<i class="send-bar"></i><span class="send-label">${esc(rotulo)}</span>`;
    travados.forEach((x) => { x.disabled = true; }); form?.classList.add('is-sending-form');
    try {
      return await fn(async () => { btn.classList.add('is-sent'); await new Promise((ok) => setTimeout(ok, 220)); });
    } finally {
      delete btn.dataset.enviando; btn.disabled = false; btn.removeAttribute('aria-busy'); btn.classList.remove('is-sending', 'is-sent');
      btn.innerHTML = original; travados.forEach((x) => { x.disabled = false; }); form?.classList.remove('is-sending-form');
    }
  }
  const botaoDe = (f) => f.querySelector('button.btn:not([type="button"])');
  function toast(msg) { const x = document.createElement('div'); x.className = 'toast'; x.textContent = msg; document.body.appendChild(x); setTimeout(() => x.remove(), 2400); }
  async function copiarTexto(valor) {
    const texto = String(valor || '');
    if (!texto) throw new Error('Link indisponível.');
    try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(texto); return; } } catch (_) {}
    const campo = document.createElement('textarea'); campo.value = texto; campo.setAttribute('readonly', ''); campo.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(campo); campo.select(); campo.setSelectionRange(0, campo.value.length);
    const ok = document.execCommand('copy'); campo.remove(); if (!ok) throw new Error('Não foi possível copiar.');
  }
  function erro(el, e) { let x = $('.error', el); if (!x) { x = document.createElement('div'); x.className = 'error'; ($('.tv-corpo', el) || el).prepend(x); } x.textContent = e.message; }
  function iniciais(nome) { return String(nome || '?').split(/\s+/).slice(0, 2).map((x) => x[0]).join('').toUpperCase(); }
  function duracao(ms) { if (ms < 0) ms = 0; const d = Math.floor(ms / 864e5), h = Math.floor(ms / 36e5) % 24, m = Math.floor(ms / 6e4) % 60; return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}min`; }
  function tempo(t) { const fim = t.resgatado_em || Date.now(); return duracao(new Date(fim) - new Date(t.criado_em)); }
  function total(t) { return duracao(new Date(t.concluido_em || Date.now()) - new Date(t.criado_em)); }
  function statusNome(v) { return ({ aberta: 'Aberta', em_andamento: 'Em andamento', aguardando: 'Aguardando', concluida: 'Concluída', cancelada: 'Cancelada' })[v] || v; }
  function shareUrl(t) { return `${location.origin}${raizTasky}/t/${t.slug}`; }
  function timeInfo(id) { return state.times.find((x)=>x.id===id) || { nome: 'Sem equipe', cor: '#788395' }; }
  function saudacao() { const h=new Date().getHours(); return h<12?'Bom dia':h<18?'Boa tarde':'Boa noite'; }
  function assetsRow(valor) {
    if (!valor) return '';
    if (/^https?:\/\//i.test(valor)) return `<a class="link-row" href="${esc(valor)}" target="_blank"><span>Assets · ${esc(valor)}</span><b>↗</b></a>`;
    return `<div class="link-row"><span>Assets · ${esc(valor)}</span><button class="btn ghost small" data-copy-assets="${esc(valor)}">Copiar caminho</button></div>`;
  }
  const slugDoLink = () => { const m = location.pathname.match(/^\/(?:tasky\/)?t\/([^/]+)/); return m && m[1]; };
  // Sem login, o link de uma task abre em leitura; sem link, vai para a entrada.
  async function abrirPublica() {
    const slug = slugDoLink(); if (!slug) return render();
    try { const j = await api(`/publico/${encodeURIComponent(slug)}`); state.publica = j.tarefa; state.times = j.times; state.semLink = ''; }
    catch (e) { state.publica = null; state.semLink = e.message; }
    render();
  }
  async function carregar() {
    if (!state.token) return abrirPublica();
    state.semConexao = '';
    try {
      const j = await api('/inicio'); Object.assign(state, j); state.usuario = j.usuario; state.publica = null;
    } catch (e) {
      // Só a sessão vencida (401, tratada em api) desloga. Queda de rede não.
      if (!state.token) return abrirPublica();
      state.semConexao = e.message;
      return render();
    }
    const match = location.pathname.match(/^\/(?:tasky\/)?t\/([^/]+)/);
    render(); conectarTempoReal();
    if (match) await abrir(match[1], false);
  }

  function atualizarAoVivo() {
    // O aviso do próprio resgate espera o canhoto terminar de se soltar.
    if (state.rasgando) { clearTimeout(state.esperaRasgo); state.esperaRasgo = setTimeout(atualizarAoVivo, 300); return; }
    clearTimeout(recargaTimer);
    recargaTimer = setTimeout(async () => {
      if (!state.token) return;
      try {
        const admin = state.aba === 'config' || state.aba === 'admin' ? api('/admin') : null;
        if (admin) admin.catch(() => {});
        await recarregar(true, admin);
      } catch (e) { if (state.token) console.warn('[Tasky] atualização em tempo real:', e.message); }
    }, 90);
  }

  async function conectarTempoReal() {
    if (!state.token || streamToken === state.token) return;
    if (streamAbort) streamAbort.abort();
    const token = state.token, controle = new AbortController(); let vigia = null;
    streamAbort = controle; streamToken = token;
    try {
      const r = await fetch(API + '/stream', { headers: { Authorization: `Bearer ${token}` }, signal: controle.signal, cache: 'no-store' });
      if (!r.ok || !r.body) throw new Error('Canal indisponível');
      const leitor = r.body.getReader(), dec = new TextDecoder(); let resto = '';
      // O servidor dá sinal a cada 25 s. Muito tempo calado é canal morto: encerra, para reconectar.
      const vigiar = () => { clearTimeout(vigia); vigia = setTimeout(() => leitor.cancel().catch(() => {}), 60000); };
      vigiar();
      while (state.token === token) {
        const { value, done } = await leitor.read(); if (done) break;
        vigiar();
        resto += dec.decode(value, { stream: true });
        const blocos = resto.split('\n\n'); resto = blocos.pop() || '';
        for (const bloco of blocos) if (/^event: mudou/m.test(bloco)) atualizarAoVivo();
      }
    } catch (e) { if (e.name !== 'AbortError') console.warn('[Tasky] tempo real:', e.message); }
    finally {
      clearTimeout(vigia);
      if (streamAbort === controle) { streamAbort = null; streamToken = null; }
      // O canal também termina sem erro (deploy, proxy). Reconecta e busca o que perdeu.
      if (state.token === token && !controle.signal.aborted) setTimeout(() => { conectarTempoReal(); atualizarAoVivo(); }, 2500);
    }
  }

  function authView() {
    const cadastro = state.authMode === 'cadastro';
    const guia = (modo, nome) => `<button type="button" role="tab" aria-selected="${cadastro === (modo === 'cadastro')}" data-auth-mode="${modo}">${nome}</button>`;
    return `<main class="entrada"><form class="tv tv-entrada" id="${cadastro?'cadastro':'login'}">
      <header class="tv-topo">${barras('framety tasky','right')}<h1>Tasky</h1></header>
      <div class="tv-corpo">
        <div class="tv-guias" role="tablist">${guia('login','Entrar')}${guia('cadastro','Criar conta')}</div>
        ${state.semLink?`<div class="error">${esc(state.semLink)}</div>`:''}${state.cadastroOk?`<div class="success" role="status">${esc(state.cadastroOk)}</div>`:''}
        <div class="field"><label for="auth-nome">Nome</label><input id="auth-nome" name="nome" autocomplete="${cadastro?'name':'username'}" required maxlength="${cadastro?80:150}" value="${esc(state.authNome||'')}"></div>
        <div class="field"><label for="auth-senha">Senha</label><input id="auth-senha" name="senha" type="password" required ${cadastro?'autocomplete="new-password" minlength="4" placeholder="Mínimo de 4 caracteres"':'autocomplete="current-password"'}>${cadastro?'<small class="dica">Os administradores conseguem ver esta senha. Não use uma senha pessoal.</small>':''}</div>
      </div>
      <div class="tv-canhoto"><button class="btn principal">${cadastro?'Pedir acesso':'Entrar'}</button></div>
    </form></main>`;
  }

  const icone = (d) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
  const ICONES = {
    time: icone('<path d="M3 9V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a3 3 0 0 0 0 6v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a3 3 0 0 0 0-6z"/><path d="M14 5v3M14 11v2M14 16v3"/>'),
    pessoa: icone('<circle cx="12" cy="8" r="4"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/>'),
    historico: icone('<path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v4.5h4.5M12 8v4l2.8 2"/>'),
    geral: icone('<rect x="4" y="4" width="7" height="9" rx="1.5"/><rect x="13" y="4" width="7" height="5" rx="1.5"/><rect x="4" y="15" width="7" height="5" rx="1.5"/><rect x="13" y="11" width="7" height="9" rx="1.5"/>'),
    config: icone('<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>'),
    lateral: icone('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="M9.5 5v14"/>'),
    sair: icone('<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 8l-4 4 4 4M6 12h9"/>'),
    busca: icone('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>'),
  };
  function side() {
    const u = state.usuario, ativas = recebidasDoTime().filter((t) => !encerrada(t)).length;
    const nomeTime = timeInfo(u.equipe).nome;
    const item = (aba, nome, icone, selo = '') => `<button class="nav-btn ${state.aba===aba?'on':''}" data-nav="${aba}" title="${esc(nome)}">${icone}<span class="nav-nome">${esc(nome)}</span>${selo}</button>`;
    return `<aside class="side ${state.side ? 'open' : ''}"><div class="side-topo"><div class="brand"><span class="brand-mark">T</span><span class="nav-nome">Tasky</span></div><button class="recolher" id="recolher" aria-label="${state.recolhida?'Expandir':'Recolher'} menu lateral" title="${state.recolhida?'Expandir':'Recolher'} menu" aria-expanded="${!state.recolhida}">${ICONES.lateral}</button></div><nav>
      ${item('painel', nomeTime, ICONES.time, ativas?`<span class="count">${ativas}</span>`:'')}
      ${item('minha', 'Minha página', ICONES.pessoa)}
      ${item('historico', 'Histórico', ICONES.historico)}
      ${u.admin ? item('admin', 'Painel geral', ICONES.geral) + item('config', 'Configurações', ICONES.config, state.cadastros_pendentes?`<span class="count alert-count">${state.cadastros_pendentes}</span>`:'') : ''}
    </nav><div class="side-foot"><div class="user-chip" title="${esc(u.nome)}"><div class="avatar">${iniciais(u.nome)}</div><div class="nav-nome"><strong>${esc(u.nome)}</strong><span>${esc((state.times.find(x=>x.id===u.equipe)||{}).nome || (u.admin?'Administrador':'Sem time'))}</span></div></div>${dentroFramePlus?'':`<button class="btn ghost small logout" id="logout" title="Sair"><span class="nav-nome">Sair</span><span class="so-recolhida">${ICONES.sair}</span></button>`}</div></aside>`;
  }
  function recebidasDoTime() { const u = state.usuario; return u.admin && !u.equipe ? state.tarefas : state.tarefas.filter((t) => t.time.id === u.equipe); }
  function metricas(lista) {
    const hoje = hojeLocal();
    const atrasadas = lista.filter((t)=>t.prazo && t.prazo < hoje && !['concluida','cancelada'].includes(t.status)).length;
    return `<div class="metrics"><div class="metric blue"><div class="metric-icon">↗</div><span>Em aberto</span><strong>${lista.filter(t=>t.status==='aberta').length}</strong><small>esperando um time</small></div><div class="metric cyan"><div class="metric-icon">◌</div><span>Em andamento</span><strong>${lista.filter(t=>t.status==='em_andamento').length}</strong><small>em produção agora</small></div><div class="metric alert"><div class="metric-icon">!</div><span>Atrasadas</span><strong>${atrasadas}</strong><small>precisam de atenção</small></div><div class="metric green"><div class="metric-icon">✓</div><span>Concluídas</span><strong>${lista.filter(t=>t.status==='concluida').length}</strong><small>histórico de entregas</small></div></div>`;
  }
  function filtradas(lista) {
    let r = lista.filter((t) => state.aba === 'historico' ? ['concluida','cancelada'].includes(t.status) : !['concluida','cancelada'].includes(t.status));
    if (state.filtro === 'recebidas') r = r.filter((t)=>t.time.id===state.usuario.equipe);
    if (state.filtro === 'minhas') r = r.filter((t)=>t.responsavel && t.responsavel.id===state.usuario.id);
    if (state.filtro === 'enviadas') r = r.filter((t)=>t.criador.id===state.usuario.id);
    if (state.busca) { const q=state.busca.toLowerCase(); r=r.filter((t)=>[t.codigo,t.tipo.nome,t.cliente,t.comentario,t.time.nome,t.criador.nome,t.responsavel&&t.responsavel.nome].join(' ').toLowerCase().includes(q)); }
    return r;
  }
  // Tinta preta ou branca conforme a cor do time, para o ingresso ficar sempre legível.
  function tintaPara(cor) {
    const m = /^#([0-9a-f]{6})$/i.exec(cor || ''); if (!m) return '#14161a';
    const [r, g, b] = [0, 2, 4].map((i) => { const v = parseInt(m[1].slice(i, i + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.2 ? '#14161a' : '#ffffff';
  }
  // A cor do ingresso é a do time que recebe a task, como está em Configurações.
  const corDaTask = (t) => (state.times.find((x) => x.id === t.time.id) || t.time).cor || '#788395';
  // Código de barras decorativo: o desenho muda com o número da task, mas não é para leitura.
  function barras(codigo, direcao = 'bottom') {
    let h = 7; for (const c of String(codigo)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const partes = []; let y = 0;
    while (y < 100) { h = (h * 1103515245 + 12345) >>> 0; const a = 1.4 + ((h >>> 16) % 4) * 1.1, v = 1.3 + ((h >>> 20) % 3) * 0.9; partes.push(`currentColor ${y}% ${Math.min(100, y + a)}%`, `transparent ${Math.min(100, y + a)}% ${Math.min(100, y + a + v)}%`); y += a + v; }
    return `<i class="tk-barras" aria-hidden="true" style="background:linear-gradient(to ${direcao},${partes.join(',')})"></i>`;
  }
  const diaCurto = (v) => new Date(v).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }).replace(' de ', ' ').replace('.', '');
  const prazoCurto = (t) => { const p = prazoInfo(t); return p.classe || !t.prazo ? p.texto : diaCurto(`${t.prazo}T00:00:00`); };
  function filaCard(t) {
    const disponivel = t.status === 'aberta' && !t.responsavel, time = timeInfo(t.criador.equipe), cor = corDaTask(t), prazo = prazoInfo(t);
    const acao = t.permissoes.resgatar ? `<button class="tk-btn" data-claim="${t.id}">Resgatar</button>` : `<span class="tk-status ${t.status}">${disponivel ? 'Na fila' : statusNome(t.status)}</span>`;
    return `<article class="tk ${disponivel?'':'tk-papel'} ${t.responsavel?'tk-destacada':''} ${t.permissoes.resgatar?'tk-rasgavel':''}" style="--team:${esc(cor)};--tinta:${tintaPara(cor)}" data-open="${t.id}" tabindex="0">
      <div class="tk-corpo"><div class="tk-lateral">${barras(t.codigo)}<span>${esc(t.codigo)}</span></div>
      <div class="tk-titulo"><strong>${esc(t.tipo.nome)}</strong><div><span class="tk-cliente">${esc(t.cliente||'Sem cliente')}</span>${t.quantidade?`<span class="tk-selo">${t.quantidade} ${t.quantidade===1?'imagem':'imagens'}</span>`:''}${['alta','urgente'].includes(t.urgencia)?`<span class="tk-selo cheio">${t.urgencia}</span>`:''}</div></div>
      <div class="tk-campo tk-pessoa"><small>Solicitante</small><b>${esc(t.criador.nome)}</b><small>${state.aba==='painel'&&state.visao==='recebidas'?`do time ${esc(time.nome)}`:`${esc(time.nome)} para ${esc(t.time.nome)}`}</small></div>
      ${t.responsavel?`<div class="tk-campo tk-resp"><small>Responsável</small><b>${esc(t.responsavel.nome)}</b></div>`:''}
      ${t.status==='concluida'&&t.concluido_em?`<div class="tk-campo tk-prazo"><small>Concluída</small><b>${diaCurto(t.concluido_em)}</b></div>`:`<div class="tk-campo tk-prazo ${prazo.classe}"><small>Prazo</small><b>${prazoCurto(t)}</b></div>`}</div>
      <div class="tk-canhoto"><div class="tk-acao"><div class="tk-tempo" data-clock="${t.id}">${tempo(t)}<small>${disponivel?'na fila':'até o resgate'}</small></div>${acao}</div>${barras(t.codigo+'b')}</div>
    </article>`;
  }
  // Prazo mais próximo primeiro, depois urgência, depois a mais antiga.
  const PESO = { urgente: 0, alta: 1, normal: 2, baixa: 3 };
  const porPrioridade = (a, b) => (a.prazo || '9999').localeCompare(b.prazo || '9999') || (PESO[a.urgencia] ?? 2) - (PESO[b.urgencia] ?? 2) || new Date(a.criado_em) - new Date(b.criado_em);
  function secaoFila(titulo, lista, vazio, classe = '') {
    if (!lista.length && !vazio) return '';
    return `<section class="queue-section ${classe}"><header class="queue-heading"><h3>${titulo}</h3><span class="queue-count">${lista.length}</span></header><div class="queue-stack">${lista.length?lista.map(filaCard).join(''):`<div class="queue-empty compact">${vazio}</div>`}</div></section>`;
  }
  function divisaoDaHome() {
    const meuTime = state.usuario.equipe, recebidas = recebidasDoTime().filter((t) => !encerrada(t)).sort(porPrioridade);
    return { recebidas, enviadas: state.tarefas.filter((t) => meuTime && t.criador.equipe === meuTime && t.time.id !== meuTime && !encerrada(t)).sort(porPrioridade) };
  }
  // Uma frase com o que pede atenção agora, no lugar de vários números soltos.
  function resumoDoDia() {
    const { recebidas } = divisaoDaHome(), fila = recebidas.filter((t) => !t.responsavel).length;
    const n = (c) => recebidas.filter((t) => prazoInfo(t).classe === c).length, atrasadas = n('atrasada'), hoje = recebidas.filter((t) => t.prazo === hojeLocal()).length;
    const partes = [fila && `${fila} esperando resgate`, atrasadas && `<em>${atrasadas} ${atrasadas===1?'atrasada':'atrasadas'}</em>`, hoje && `${hoje} para hoje`].filter(Boolean);
    return partes.length ? partes.join(', ').replace(/, ([^,]*)$/, ' e $1') + '.' : recebidas.length ? 'Tudo em produção e dentro do prazo.' : 'Nada pendente para o seu time.';
  }
  function listasDaHome() {
    const todas = divisaoDaHome(), q = state.buscaHome.trim().toLowerCase(), enviadas = state.visao === 'enviadas';
    const lista = todas[enviadas ? 'enviadas' : 'recebidas'].filter((t) => !q || [t.codigo, t.tipo.nome, t.cliente, t.comentario, t.time.nome, t.criador.nome, timeInfo(t.criador.equipe).nome, t.responsavel && t.responsavel.nome].join(' ').toLowerCase().includes(q));
    if (q && !lista.length) return '<div class="queue-empty compact"><strong>Nada encontrado.</strong><p>Nenhuma task combina com essa busca.</p></div>';
    const fila = lista.filter((t) => !t.responsavel), producao = lista.filter((t) => t.responsavel);
    return secaoFila('Esperando resgate', fila, q ? '' : enviadas ? (producao.length ? '' : '<strong>Nenhum pedido em aberto.</strong><p>O que sua equipe pedir a outros times aparece aqui.</p>') : '<strong>Fila zerada.</strong><p>Quando outro time pedir algo, a task aparece aqui.</p>')
      + secaoFila('Em produção', producao, '');
  }
  function homeTime() {
    const { recebidas, enviadas } = divisaoDaHome(), aba = (id, nome, n) => `<button class="${state.visao===id?'on':''}" data-visao="${id}" aria-pressed="${state.visao===id}">${nome}<b>${n}</b></button>`;
    return `<div class="home-barra"><div class="home-abas">${aba('recebidas', 'Recebidas', recebidas.length)}${aba('enviadas', 'Enviadas', enviadas.length)}</div><label class="home-busca">${ICONES.busca}<input id="busca-home" type="search" value="${esc(state.buscaHome)}" placeholder="Buscar task, cliente ou pessoa" aria-label="Buscar"></label></div><div id="home-listas">${listasDaHome()}</div>`;
  }
  function listaTasks(itens) { return itens.length ? itens.map(filaCard).join('') : `<div class="empty"><strong>Nada por aqui.</strong>${state.busca?'Nenhuma task combina com essa busca.':'As tasks que combinam com este filtro aparecerão aqui.'}</div>`; }
  function painel(lista = state.tarefas) {
    const itens = filtradas(lista);
    return `${metricas(lista)}<div class="toolbar"><div class="seg">${['todas','recebidas','minhas','enviadas'].map((x)=>`<button class="${state.filtro===x?'on':''}" data-filter="${x}">${({todas:'Todas',recebidas:'Do meu time',minhas:'Resgatadas por mim',enviadas:'Enviadas'})[x]}</button>`).join('')}</div><input class="search" id="search" value="${esc(state.busca)}" placeholder="Buscar task, cliente ou pessoa"></div><div class="queue-stack" id="task-list">${listaTasks(itens)}</div>`;
  }
  function minhaPagina() {
    const eu = state.usuario.id;
    const pendentes = state.tarefas.filter(t=>t.responsavel&&t.responsavel.id===eu&&!['concluida','cancelada'].includes(t.status)).sort((a,b)=>new Date(b.resgatado_em)-new Date(a.resgatado_em));
    const concluidas = state.tarefas.filter(t=>t.responsavel&&t.responsavel.id===eu&&t.status==='concluida').sort((a,b)=>new Date(b.concluido_em)-new Date(a.concluido_em));
    const hoje = new Date().toDateString();
    const chegaramHoje = state.tarefas.filter(t=>t.time.id===state.usuario.equipe&&new Date(t.criado_em).toDateString()===hoje).length;
    const abertasHoje = state.tarefas.filter(t=>t.time.id===state.usuario.equipe&&new Date(t.criado_em).toDateString()===hoje&&t.status==='aberta').length;
    const resolvidasHoje = state.tarefas.filter(t=>t.time.id===state.usuario.equipe&&t.concluido_em&&new Date(t.concluido_em).toDateString()===hoje).length;
    const secao = (titulo, n, extra, itens, vazio) => `<section class="queue-section"><div class="queue-heading"><h3>${titulo}</h3><span class="queue-count">${n}</span>${extra}</div><div class="queue-stack">${itens.length ? itens.map(filaCard).join('') : `<div class="queue-empty compact">${vazio}</div>`}</div></section>`;
    return `${secao('Comigo agora', pendentes.length, '', pendentes, 'Nenhuma entrega pendente com você.')}
      ${secao('Últimas concluídas', concluidas.length, `<select id="completed-limit" aria-label="Quantas mostrar">${[3,5,10].map(n=>`<option value="${n}" ${state.concluidasN===n?'selected':''}>Mostrar ${n}</option>`).join('')}</select>`, concluidas.slice(0, state.concluidasN), 'Você ainda não concluiu nenhuma task.')}
      <section class="personal-grid duas">
      <article class="dash-card members-card"><header><div><span class="dash-icon">◎</span><h2>Membros do meu time</h2></div><b>${state.membros.length}</b></header><div class="member-heads">${state.membros.map(m=>`<div class="member-head" title="${esc(m.nome)} · ${m.admin?'Administrador':'Membro'}"><span>${iniciais(m.nome)}</span><i></i></div>`).join('')}</div></article>
      <article class="dash-card summary-card"><header><div><span class="dash-icon">↗</span><h2>Resumo do dia</h2></div><span>HOJE</span></header><p>Movimento da sua equipe desde o início do dia.</p><div class="summary-number"><strong>${chegaramHoje}</strong><span>tasks chegaram</span></div><div class="summary-bars"><div><span>Disponíveis</span><b>${abertasHoje}</b></div><progress max="${Math.max(chegaramHoje,1)}" value="${abertasHoje}"></progress><div><span>Concluídas hoje</span><b>${resolvidasHoje}</b></div><progress max="${Math.max(chegaramHoje,1)}" value="${resolvidasHoje}"></progress></div></article></section>`;
  }
  function adminPainel() { return painel(state.tarefas); }
  function configPainel() {
    if (!state.admin) return `<div class="empty"><strong>Carregando configurações…</strong></div>`;
    const cadastros = state.admin.cadastros || [];
    return `<div class="settings-layout"><section class="panel pending-settings ${cadastros.length?'has-pending':''}"><div class="settings-head"><div><span class="eyebrow">APROVAÇÕES</span><h2>Cadastros pendentes <b>${cadastros.length}</b></h2><p>Escolha o time antes de liberar o acesso ao Tasky e ao FramePlus.</p></div></div>${cadastros.length?`<div class="pending-users">${cadastros.map(c=>`<div class="pending-user"><span class="member-admin-avatar">${iniciais(c.nome)}</span><div><strong>${esc(c.nome)}</strong><small>Solicitado em ${fmt(c.criado_em)}</small></div><select data-pending-team="${c.id}" data-draft="cad-${c.id}" aria-label="Time de ${esc(c.nome)}"><option value="">Escolha o time</option>${state.admin.times.map(t=>`<option value="${t.id}">${esc(t.nome)}</option>`).join('')}</select><button class="btn small" data-approve-user="${c.id}">Aprovar</button><button class="btn danger small" data-reject-user="${c.id}">Recusar</button></div>`).join('')}</div>`:`<div class="settings-empty">Nenhum cadastro aguardando aprovação.</div>`}</section><section class="panel team-settings"><div class="settings-head"><div><span class="eyebrow">IDENTIDADE</span><h2>Times e cores</h2><p>A cor salva aqui será usada nos LEDs e cards de todo o Tasky.</p></div></div>${state.admin.times.map((t)=>`<form class="team-setting" data-team-form="${t.id}"><label class="color-control"><input type="color" name="cor" value="${esc(t.cor||'#7c6cff')}"><span style="--swatch:${esc(t.cor||'#7c6cff')}"></span></label><input name="nome" value="${esc(t.nome)}" data-draft="time-${t.id}" aria-label="Nome do time"><span>${state.admin.usuarios.filter(u=>u.equipe===t.id).length} membros</span><button class="btn small">Salvar cor e nome</button></form>`).join('')}<form id="novo-time" class="new-team"><input type="color" name="cor" value="#7c6cff"><input class="search" name="nome" data-draft="novo-time" placeholder="Nome do novo time" required><button class="btn secondary small">Adicionar time</button></form></section>
      <section class="panel members-settings"><div class="settings-head"><div><span class="eyebrow">ACESSOS</span><h2>Membros</h2><p>Veja os logins, troque a equipe, promova administradores ou remova acessos.</p></div><div class="acoes-membros"><button class="btn ghost small" id="logins-time">Logins por time</button><button class="btn small" id="novo-usuario">Novo usuário</button></div></div><div class="members-admin">${state.admin.usuarios.map((u)=>`<div class="member-admin-row"><span class="member-admin-avatar">${iniciais(u.nome)}</span><div><strong>${esc(u.nome)}</strong><small>${esc(timeInfo(u.equipe).nome)}</small></div><select data-user-team="${u.id}"><option value="">Sem time</option>${state.admin.times.map((t)=>`<option value="${t.id}" ${u.equipe===t.id?'selected':''}>${esc(t.nome)}</option>`).join('')}</select><button class="admin-switch ${u.admin?'on':''}" data-user-admin="${u.id}" data-admin="${!!u.admin}">${u.admin?'Admin':'Usuário'}</button><button class="btn ghost small" data-acesso="${u.id}" aria-label="Login e senha de ${esc(u.nome)}">Login</button>${u.id!==state.usuario.id?`<button class="btn danger small" data-remove-user="${u.id}">Remover</button>`:'<span></span>'}</div>`).join('')}</div></section>
      <section class="settings-secondary"><section class="panel"><h2>Tipos de task</h2><div class="type-list">${state.admin.tipos.map((t)=>`<div class="type-item ${t.ativo===false?'off':''}"><div><strong>${esc(t.nome)}</strong><small style="display:block;color:var(--muted)">${t.pede_quantidade?'Pede quantidade':'Sem quantidade'}</small></div><button class="btn ghost small" data-toggle-type="${t.id}" data-active="${t.ativo!==false}">${t.ativo!==false?'Desativar':'Ativar'}</button></div>`).join('')}</div><form id="novo-tipo" style="margin-top:14px"><div class="field"><input name="nome" data-draft="novo-tipo" placeholder="Novo tipo de task" required></div><label style="font-size:13px"><input type="checkbox" name="pede_quantidade"> Pedir quantidade</label><button class="btn small" style="margin-top:10px">Adicionar tipo</button></form></section><section class="panel"><h2>Pasta raiz</h2><p style="color:var(--muted);font-size:13px">As pastas mensais e as tasks são criadas aqui.</p><a class="btn ghost small" href="${esc(state.admin.raiz_url)}" target="_blank">Abrir RAIZ TASKY</a></section></section></div>`;
  }
  function appView() {
    const titulo = state.aba==='historico'?'Histórico':state.aba==='admin'?'Painel geral':state.aba==='config'?'Configurações':state.aba==='minha'?`${saudacao()}, ${esc(state.usuario.nome.split(' ')[0])}`:`${saudacao()}, ${esc(state.usuario.nome.split(' ')[0])}`;
    const partes = new Intl.DateTimeFormat('pt-BR',{weekday:'long',day:'2-digit'}).formatToParts(new Date());
    const hoje = `${partes.find(x=>x.type==='weekday').value}, dia ${partes.find(x=>x.type==='day').value}`.toUpperCase();
    return `<div class="shell ${state.recolhida?'recolhida':''}">${side()}${state.side?'<div class="side-veil" id="side-veil"></div>':''}<main class="main"><header class="topbar"><div style="display:flex;gap:12px"><button class="btn ghost mobile-menu" id="menu" aria-label="Abrir menu">☰</button><div><span class="eyebrow">${state.aba==='painel'||state.aba==='minha'?hoje:'TASKY · FRAMETY'}</span><h1>${titulo}</h1>${state.aba==='painel'?`<p class="resumo">${resumoDoDia()}</p>`:''}</div></div><div class="top-actions">${dentroFramePlus?'<button class="btn ghost" id="recarregar" title="Recarregar o Tasky" aria-label="Recarregar o Tasky"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 4.5V11h-6.5"/></svg></button>':''}<button class="btn" id="new-task"><span>＋</span> Nova task</button></div></header><section id="content">${state.aba==='painel'?homeTime():state.aba==='minha'?minhaPagina():state.aba==='config'?configPainel():state.aba==='admin'?adminPainel():painel()}</section></main>${state.detalhe?drawer(state.detalhe):''}</div>`;
  }
  // Ao editar, o tipo atual continua na lista mesmo que tenha sido desativado.
  function tiposDoForm(base) { return base && !state.tipos.some((t) => t.id === base.tipo.id) ? [...state.tipos, base.tipo] : state.tipos; }
  function modalNova(base, editando = false) {
    const propria = state.usuario.equipe, time = { cor: base ? corDaTask(base) : '#cfcabb' };
    return `<div class="modal-wrap" id="modal"><form class="tv tv-form" id="task-form" data-edit="${editando&&base?base.id:''}" style="--team:${esc(time.cor)};--tinta:${tintaPara(time.cor)}" role="dialog" aria-labelledby="task-modal-title">
      <header class="tv-topo"><div class="tv-codigo">${barras(editando?base.codigo:'nova task','right')}<span>${editando?esc(base.codigo):'Novo pedido'}</span></div><button type="button" class="tv-fechar" data-close aria-label="Fechar">×</button><h2 id="task-modal-title">${base?esc(base.tipo.nome):'Nova task'}</h2></header>
      <div class="tv-corpo"><div class="tv-campos">
        <div class="field"><label for="task-destination">Para qual time?</label><select name="time_id" id="task-destination" required ${editando&&base.responsavel?'disabled':''}><option value="">Selecione</option>${state.times.filter(t=>editando||state.usuario.admin||t.id!==propria).map(t=>`<option value="${t.id}" ${base&&base.time.id===t.id?'selected':''}>${esc(t.nome)}</option>`).join('')}</select></div>
        <div class="field"><label for="tipo-select">Tipo de task</label><select name="tipo_id" id="tipo-select" required><option value="">Selecione</option>${tiposDoForm(base).map(t=>`<option value="${t.id}" data-qtd="${!!t.pede_quantidade}" ${base&&base.tipo.id===t.id?'selected':''}>${esc(t.nome)}</option>`).join('')}</select></div>
        <div class="field inteiro"><label for="f-cliente">Cliente</label><input id="f-cliente" name="cliente" value="${esc(base&&base.cliente||'')}" maxlength="120" placeholder="Nome do cliente ou empreendimento"></div>
        <div class="inteiro tv-trio"><div class="field"><label for="f-urgencia">Urgência</label><select id="f-urgencia" name="urgencia">${['baixa','normal','alta','urgente'].map(x=>`<option value="${x}" ${(base?base.urgencia:'normal')===x?'selected':''}>${x[0].toUpperCase()+x.slice(1)}</option>`).join('')}</select></div><div class="field"><label for="f-prazo">Prazo</label><input id="f-prazo" name="prazo" type="date" value="${base&&base.prazo||''}"></div><div class="field" id="qtd-field" style="display:none"><label for="f-qtd">Imagens</label><input id="f-qtd" name="quantidade" type="number" min="1" max="999" value="${base&&base.quantidade||''}"></div></div>
        <div class="field inteiro cresce"><label for="f-briefing">Briefing</label><textarea id="f-briefing" name="comentario" maxlength="4000" placeholder="Explique o que precisa ser feito">${esc(base&&base.comentario||'')}</textarea></div>
        <div class="field inteiro"><label for="f-assets">Caminho dos assets</label><input id="f-assets" name="assets_url" type="text" value="${esc(base&&base.assets_url||'')}" placeholder="Caminho local, pasta do servidor ou link"></div>
      </div></div>
      <footer class="tv-canhoto"><div class="tv-linha"><button type="button" class="btn leve" data-close>Cancelar</button><button class="btn principal">${editando?'Salvar alterações':'Criar task e pasta'}</button></div></footer>
    </form></div>`;
  }
  // Capa limpa e nome embaixo; o vídeo só carrega quando alguém dá play.
  function media(a) {
    const video = /^video\//.test(a.tipo), imagem = /^image\//.test(a.tipo), drive = `href="${esc(a.url)}" target="_blank" rel="noopener"`;
    const capa = video ? `<video src="${esc(a.arquivo)}" poster="${esc(a.capa)}" preload="none" playsinline></video><button type="button" class="media-play" aria-label="Assistir ${esc(a.nome)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></button>`
      : `<a ${drive} aria-label="Abrir ${esc(a.nome)} no Drive">${imagem ? `<img src="${esc(a.capa)}" loading="lazy" alt="">` : '<span class="media-file">↗</span>'}</a>`;
    return `<div class="media"><div class="media-quadro">${capa}</div><a class="media-name" ${drive} title="${esc(a.nome)}">${esc(a.nome)}</a></div>`;
  }
  function acaoNome(h) {
    const st = /^Status: (\w+)$/.exec(h.detalhe || '');
    if (st) return `mudou a situação para ${statusNome(st[1])}`;
    return ({ criada: 'criou a task', editada: 'editou os dados', resgatada: 'resgatou a task', devolvida: 'devolveu a task à fila', transferida: `transferiu a task ${(h.detalhe || '').replace(/^Para/, 'para')}`, duplicada: 'criou a task a partir de outra', excluida: 'excluiu a task' })[h.acao] || h.acao;
  }
  function drawer(t) {
    const eu = state.usuario ? state.usuario.id : null, solicitante = timeInfo(t.criador.equipe), prazo = prazoInfo(t), msgs = t.mensagens || [], hist = t.historico || [];
    // Cada task abre no Pedido; a guia escolhida só vale enquanto ela está aberta.
    if (state.guiaDe !== t.id) { state.guiaDe = t.id; state.guia = 'pedido'; }
    const guias = [['pedido', 'Pedido'], ['arquivos', 'Arquivos', t.arquivos.length], ['chat', 'Chat', msgs.length], ['historico', 'Histórico']];
    const painel = (id, html) => `<section class="tv-painel p-${id}" id="painel-${id}" role="tabpanel" aria-labelledby="guia-${id}" ${state.guia===id?'':'hidden'}>${html}</section>`;
    return `<div class="drawer-wrap" id="drawer"><aside class="tv" data-task="${t.id}" role="dialog" aria-label="${esc(t.codigo)}" style="--team:${esc(corDaTask(t))};--tinta:${tintaPara(corDaTask(t))}">
      <header class="tv-topo"><div class="tv-codigo">${barras(t.codigo,'right')}<span>${esc(t.codigo)}</span></div>${state.usuario?'<button class="tv-fechar" data-close-detail aria-label="Fechar">×</button>':''}
        <h2>${esc(t.tipo.nome)}</h2><div class="tv-sub"><span class="tk-cliente">${esc(t.cliente||'Sem cliente')}</span>${t.quantidade?`<span class="tk-selo">${t.quantidade} ${t.quantidade===1?'imagem':'imagens'}</span>`:''}${['alta','urgente'].includes(t.urgencia)?`<span class="tk-selo cheio">${t.urgencia}</span>`:''}</div></header>
      <div class="tv-corpo">
        <div class="tv-dados"><div><small>De</small><b>${esc(t.criador.nome)}</b><small>${esc(solicitante.nome)}</small></div><div><small>Para</small><b>${t.responsavel?esc(t.responsavel.nome):'Ninguém ainda'}</b><small>${esc(t.time.nome)}</small></div><div class="tk-prazo ${prazo.classe}"><small>Prazo</small><b>${prazoCurto(t)}</b></div><div><small>Até o resgate</small><b>${tempo(t)}</b><small>${total(t)} no total</small></div></div>
        <div class="tv-guias" role="tablist">${guias.map(([id,nome,n])=>`<button type="button" role="tab" id="guia-${id}" data-guia="${id}" aria-controls="painel-${id}" aria-selected="${state.guia===id}">${nome}${n?`<i>${n}</i>`:''}</button>`).join('')}</div>
        <div class="tv-paineis">
        ${painel('pedido',`<div class="note">${t.comentario?esc(t.comentario):'<span class="vazio">Pedido sem briefing.</span>'}</div><div class="links">${assetsRow(t.assets_url)}<div class="link-row drive-link">${t.drive_url?`<a href="${esc(t.drive_url)}" target="_blank"><span>Pasta final no Google Drive</span><b>↗</b></a>`:`<span class="sem-pasta">${t.drive_criando?'Criando a pasta no Google Drive…':'A pasta do Google Drive ainda não foi criada'}</span>`}<button class="btn small" data-copy-drive="${esc(t.drive_url||'')}" ${t.drive_url?'':'disabled'}>Copiar link</button></div></div>`)}
        ${painel('arquivos',`${t.permissoes.conversar?`<div class="tv-envio"><input id="final-url" data-draft="final-${t.id}" aria-label="Link final" value="${esc(t.final_url||'')}" placeholder="Cole aqui o link final"><button class="btn small" data-save-final="${t.id}">Salvar</button></div>`:''}${/^https?:\/\//i.test(t.final_url)?`<a class="link-row" href="${esc(t.final_url)}" target="_blank"><span>Entrega final · ${esc(t.final_url)}</span><b>↗</b></a>`:''}${t.drive_erro?`<div class="error">${esc(t.drive_erro)}</div>`:''}<div class="tv-barra"><span>${t.arquivos.length?'Arquivos na pasta do Drive':'Nenhum arquivo na pasta do Drive ainda.'}</span>${t.publica?'':`<button class="btn small" data-refresh-files="${t.id}">Atualizar</button>`}</div><div class="media-grid">${t.arquivos.map(media).join('')}</div>`)}
        ${painel('chat',`<div class="chat">${msgs.length?msgs.map(m=>`<div class="message ${m.autor.id===eu?'mine':''}"><strong>${esc(m.autor.nome)}</strong><time>${fmt(m.em)}</time><p>${esc(m.mensagem)}</p></div>`).join(''):`<p class="vazio">${t.responsavel?'Nenhuma mensagem ainda.':'O chat abre quando alguém resgatar a task.'}</p>`}</div>${t.permissoes.conversar?`<form class="tv-envio" id="chat-form" data-id="${t.id}"><input name="mensagem" data-draft="chat-${t.id}" maxlength="4000" placeholder="Escreva sobre esta task" autocomplete="off" aria-label="Mensagem"><button class="btn small">Enviar</button></form>`:''}`)}
        ${painel('historico',`<ol class="timeline">${[...hist].reverse().map(h=>`<li><time>${fmt(h.em)}</time><span><b>${esc(h.por?h.por.nome:'Sistema')}</b> ${esc(acaoNome(h))}</span></li>`).join('')}</ol>`)}
        </div>
      </div>
      <footer class="tv-canhoto">
        ${t.permissoes.conversar?`<div class="tv-controles"><div class="field"><label for="status-task">Situação</label><select id="status-task" data-id="${t.id}">${['aberta','em_andamento','aguardando','concluida','cancelada'].filter(x=>t.responsavel||x===t.status||['aberta','cancelada'].includes(x)).map(x=>`<option value="${x}" ${t.status===x?'selected':''}>${x==='aberta'&&t.responsavel?'Aberta (devolver à fila)':statusNome(x)}</option>`).join('')}</select></div>${t.transferir_para&&t.transferir_para.length?`<div class="field"><label for="transferir-para">Transferir para</label><div class="tv-envio"><select id="transferir-para" data-draft="transf-${t.id}"><option value="">Alguém da ${esc(t.time.nome)}</option>${t.transferir_para.map(p=>`<option value="${p.id}">${esc(p.nome)}</option>`).join('')}</select><button class="btn small" data-transferir="${t.id}">Transferir</button></div></div>`:''}</div>`:`<div class="tv-situacao"><small>Situação</small><b>${statusNome(t.status)}</b>${t.publica?`<small>${state.usuario?'Somente leitura: esta task é de outro time.':'Somente leitura. Entre no Tasky para comentar ou editar.'}</small>`:''}</div>`}
        <div class="tv-linha">${t.permissoes.resgatar?`<button class="btn principal" data-claim="${t.id}">Resgatar para mim</button>`:''}${t.responsavel&&t.permissoes.conversar&&!encerrada(t)?`<button class="btn principal" data-concluir="${t.id}">Concluir task</button>`:''}${state.usuario?'':'<button class="btn principal" id="entrar">Entrar no Tasky</button>'}<button class="btn leve" data-share="${t.id}">Copiar link</button>${t.permissoes.editar?`<button class="btn leve" data-edit-task="${t.id}">Editar</button>`:''}${t.permissoes.excluir?`<button class="btn leve" data-delete="${t.id}">Excluir</button>`:''}</div>
      </footer></aside></div>`;
  }

  function semConexaoView() { return `<div class="offline"><div class="brand"><span class="brand-mark">T</span>Tasky</div><h1>Sem conexão com o Tasky</h1><p>Sua sessão continua aberta. Verifique a internet e tente de novo.</p><button class="btn" id="tentar-de-novo">Tentar de novo</button></div>`; }
  // A tela é refeita a cada evento do time. Guarda o que a pessoa estava digitando,
  // o cursor e a rolagem, para que a ação de outra pessoa não apague nada.
  function render() {
    const app = document.getElementById('app'), foco = document.activeElement, rascunhos = new Map();
    $$('[data-draft]', app).forEach((x) => { const base = x.tagName === 'SELECT' ? '' : x.defaultValue; if (x.value !== base) rascunhos.set(x.dataset.draft, x.value); });
    const alvo = app.contains(foco) ? (foco.dataset.draft ? `[data-draft="${foco.dataset.draft}"]` : foco.id ? `#${foco.id}` : '') : '';
    let ini = null, fim = null; try { ini = foco.selectionStart; fim = foco.selectionEnd; } catch (_) {}
    const antes = $('.tv', app), QUADROS = ['.tv', '.chat', '.note', '.media-grid', '.timeline'], rolagem = QUADROS.map((q) => { const x = antes && (q === '.tv' ? antes : $(q, antes)); return x ? { y: x.scrollTop, fim: x.scrollHeight - x.clientHeight - x.scrollTop < 8 } : null; }), ficha = antes ? antes.dataset.task : '';
    app.innerHTML = state.token && state.usuario ? appView() : state.token && state.semConexao ? semConexaoView() : state.publica ? drawer(state.publica) : authView();
    $$('[data-draft]', app).forEach((x) => { if (rascunhos.has(x.dataset.draft)) x.value = rascunhos.get(x.dataset.draft); if (x.tagName === 'SELECT' && x.selectedIndex < 0) x.selectedIndex = 0; });
    const depois = $('.tv', app); const mesma = depois && depois.dataset.task === ficha;
    // Cada quadro volta para onde estava; o chat acompanha a última mensagem.
    if (depois) QUADROS.forEach((q, i) => { const x = q === '.tv' ? depois : $(q, depois), g = mesma ? rolagem[i] : null; if (!x) return; if (q === '.chat' && (!g || g.fim)) x.scrollTop = x.scrollHeight; else if (g) x.scrollTop = g.y; });
    document.body.classList.toggle('com-ficha', !!depois);
    const volta = alvo && $(alvo, app);
    if (volta) { volta.focus({ preventScroll: true }); if (ini != null) try { volta.setSelectionRange(ini, fim); } catch (_) {} }
    bind();
  }
  function formObj(f) { return Object.fromEntries(new FormData(f).entries()); }
  async function abrir(id, push = true) {
    try { const j = await api(`/tarefas/${id}`); state.detalhe = j.tarefa; if (push) history.pushState({},'',`${raizTasky}/t/${j.tarefa.slug}`); render(); }
    catch (e) {
      if (!state.token) return;
      // Logado, mas a task é de outro time: o link ainda vale para leitura.
      if (e.status === 404 && !push) try { const j = await api(`/publico/${encodeURIComponent(id)}`); state.times = [...state.times, ...j.times.filter((x) => !state.times.some((y) => y.id === x.id))]; state.detalhe = j.tarefa; return render(); } catch (_) {}
      if (!push) history.replaceState({},'',raizTasky || '/'); toast(e.status === 404 ? 'Essa task não existe mais ou é de outro time.' : e.message); }
  }
  // Pede tudo junto e desenha uma vez. Se outro pedido começou depois, a resposta
  // deste é velha e não volta para a tela o que já mudou.
  let pedidoN = 0;
  async function recarregar(manterDetalhe, admin) {
    const n = ++pedidoN, id = manterDetalhe && state.detalhe && state.detalhe.id;
    const ficha = id ? api(state.detalhe.publica ? `/publico/${id}` : `/tarefas/${id}`) : null;
    if (ficha) ficha.catch(() => {});
    const j = await api('/inicio'), a = admin ? await admin : null;
    if (n !== pedidoN) return;
    Object.assign(state, j); if (a) state.admin = a;
    if (id) {
      try { const d = await ficha; if (state.detalhe && state.detalhe.id === id) state.detalhe = d.tarefa; }
      catch (e) { if (e.status !== 404) throw e; state.detalhe = null; history.replaceState({},'',raizTasky || '/'); toast('Essa task foi excluída ou saiu do seu time.'); }
    }
    render();
  }
  // O canhoto fica meio rasgado enquanto o servidor responde, se solta só com a
  // confirmação e o ingresso desliza até "Em produção". Se falhar, volta ao lugar.
  function resgatar(b) {
    if (b.dataset.enviando) return;
    const id = b.dataset.claim, cartao = b.closest('.tk'), anima = cartao && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    let preso = !!cartao;
    if (cartao) { state.rasgando = (state.rasgando || 0) + 1; cartao.classList.add('rasgando'); }
    const solta = () => { if (preso) { preso = false; state.rasgando -= 1; } };
    return enviando(b, 'Resgatando…', async () => {
      await api(`/tarefas/${id}/resgatar`, { method: 'POST' });
      let antes = null;
      if (anima && cartao.isConnected) {
        cartao.classList.add('rasgou'); await new Promise((ok) => setTimeout(ok, 420));
        if (cartao.isConnected) antes = cartao.getBoundingClientRect().top;
      }
      solta();
      await recarregar(true); toast('Task resgatada para você');
      const novo = antes === null ? null : $(`.tk[data-open="${id}"]`);
      if (novo) {
        const dy = antes - novo.getBoundingClientRect().top, curva = 'cubic-bezier(.2,.75,.25,1)';
        novo.style.zIndex = 5;
        novo.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 480, easing: curva }).onfinish = () => { novo.style.zIndex = ''; };
        $('.tk-canhoto', novo).animate([{ opacity: 0, transform: 'translate(46px,10px) rotate(7deg)' }, { opacity: 1, transform: 'none' }], { duration: 300, delay: 360, easing: curva, fill: 'backwards' });
      }
    }).catch((x) => { solta(); cartao?.classList.remove('rasgando', 'rasgou'); toast(x.message); atualizarAoVivo(); });
  }
  function fecharFicha() { if (!state.detalhe) return; state.detalhe = null; history.pushState({},'',raizTasky || '/'); render(); }
  function abrirModal(base, editando) { $('#modal')?.remove(); document.body.insertAdjacentHTML('beforeend', modalNova(base, editando)); bind(); $('#task-form select:not([disabled])')?.focus(); }
  // ── logins: ver, trocar a senha, criar pessoa e copiar por time ──
  const enderecoTasky = () => `${location.origin}${raizTasky || '/'}`;
  const textoAcesso = (a) => `${a.nome}\nUsuário: ${a.usuario}\nSenha: ${a.senha || '(a que você já usa)'}`;
  const textoPessoa = (a) => `Acesso ao Tasky e ao FramePlus\n${enderecoTasky()}\n\n${textoAcesso(a)}`;
  const textoTime = (nome, lista) => `Acessos ${nome} · Tasky e FramePlus\n${enderecoTasky()}\n\n${lista.map(textoAcesso).join('\n\n')}`;
  function janela(etiqueta, titulo, corpo, rodape) {
    $('#modal')?.remove();
    document.body.insertAdjacentHTML('beforeend', `<div class="modal-wrap" id="modal"><form class="tv tv-form tv-acesso" style="--team:#cfcabb;--tinta:#1b1c1f" role="dialog" aria-labelledby="acesso-titulo"><header class="tv-topo"><div class="tv-codigo"><span>${esc(etiqueta)}</span></div><button type="button" class="tv-fechar" data-close aria-label="Fechar">×</button><h2 id="acesso-titulo">${esc(titulo)}</h2></header><div class="tv-corpo">${corpo}</div><footer class="tv-canhoto"><div class="tv-linha">${rodape}</div></footer></form></div>`);
    const m = $('#modal'); $$('[data-close]', m).forEach((x) => { x.onclick = () => m.remove(); });
    m.onkeydown = (e) => { if (e.key === 'Escape') m.remove(); };
    return m;
  }
  const copiar = (t, aviso) => copiarTexto(t).then(() => toast(aviso), (x) => toast(x.message));
  const cartaoAcesso = (a, gerar) => `<div class="acesso" data-id="${a.id}"><strong>${esc(a.nome)}</strong><dl><dt>Usuário</dt><dd>${esc(a.usuario)}</dd><dt>Senha</dt><dd>${a.senha ? esc(a.senha) : '<em>aparece quando a pessoa entrar de novo</em>'}</dd></dl><div class="acesso-acoes">${gerar ? `<button type="button" class="btn small leve" data-gerar="${a.id}">Nova senha</button>` : ''}<button type="button" class="btn small" data-copiar="${a.id}">Copiar</button></div></div>`;
  const SAI = 'A pessoa vai precisar entrar de novo no Tasky e no FramePlus com a senha nova.';
  async function verAcesso(id, pronto) {
    const a = pronto || (await api(`/admin/acessos?usuario=${encodeURIComponent(id)}`)).acessos[0];
    if (!a) return toast('Usuário não encontrado.');
    const m = janela(pronto ? 'Pessoa criada' : 'Login', a.nome, `${cartaoAcesso(a)}${pronto ? '' : `<div class="field"><label for="nova-senha">Trocar a senha</label><div class="tv-envio"><input id="nova-senha" minlength="6" autocomplete="off" spellcheck="false" placeholder="Digite ou deixe vazio para sortear"><button class="btn small">Trocar</button></div><small class="dica">${SAI}</small></div>`}`, '<button type="button" class="btn leve" data-close>Fechar</button>');
    $('[data-copiar]', m).onclick = () => copiar(textoPessoa(a), 'Login copiado');
    const f = $('form', m); f.onsubmit = (e) => {
      e.preventDefault(); if (pronto) return; $('.error', f)?.remove(); const campo = $('#nova-senha', m);
      enviando($('.tv-envio button', m), 'Trocando…', async () => {
        const j = await api(`/admin/usuarios/${a.id}/senha`, { method: 'POST', body: { senha: campo.value } });
        a.senha = j.acesso.senha; $('.acesso dd:last-of-type', m).textContent = a.senha; campo.value = ''; toast('Senha trocada');
      }).catch((x) => erro(f, x));
    };
    if (!pronto) campoPronto('#nova-senha', m);
  }
  const campoPronto = (s, m) => $(s, m)?.focus();
  function novoUsuario() {
    const times = state.admin.times.map((t) => `<option value="${t.id}">${esc(t.nome)}</option>`).join('');
    const m = janela('Novo acesso', 'Novo usuário', `<div class="field"><label for="nu-nome">Nome</label><input id="nu-nome" name="nome" required minlength="2" maxlength="80" autocomplete="off"></div><div class="field"><label for="nu-time">Time</label><select id="nu-time" name="equipe" required><option value="">Selecione</option>${times}</select></div><div class="field"><label for="nu-senha">Senha</label><input id="nu-senha" name="senha" minlength="6" autocomplete="off" spellcheck="false" placeholder="Deixe vazio para sortear"></div>`, '<button type="button" class="btn leve" data-close>Cancelar</button><button class="btn principal">Criar usuário</button>');
    const f = $('form', m); campoPronto('#nu-nome', m);
    f.onsubmit = (e) => {
      e.preventDefault(); $('.error', f)?.remove();
      enviando(botaoDe(f), 'Criando…', async () => {
        const j = await api('/admin/usuarios', { method: 'POST', body: formObj(f) });
        pedidoN++; if (state.admin) state.admin.usuarios = [...state.admin.usuarios.filter((u) => u.id !== j.usuario.id), j.usuario];
        render(); verAcesso(j.usuario.id, j.acesso); atualizarAoVivo();
      }).catch((x) => erro(f, x));
    };
  }
  function loginsDoTime() {
    const times = state.admin.times, inicial = state.loginsDe && times.some((t) => t.id === state.loginsDe) ? state.loginsDe : '';
    const m = janela('Acessos', 'Logins por time', `<div class="field"><label for="lt-time">Time</label><select id="lt-time"><option value="">Selecione</option>${times.map((t) => `<option value="${t.id}" ${t.id === inicial ? 'selected' : ''}>${esc(t.nome)}</option>`).join('')}</select></div><div class="acessos" id="lt-lista"></div>`, '<button type="button" class="btn leve" data-close>Fechar</button><button class="btn principal" disabled>Copiar todos</button>');
    const f = $('form', m), sel = $('#lt-time', m), tudo = $('.btn.principal', m), quadro = $('#lt-lista', m); let lista = [], n = 0;
    const nome = () => times.find((t) => t.id === sel.value)?.nome || '';
    const desenhar = () => {
      tudo.disabled = !lista.length;
      quadro.innerHTML = lista.length ? lista.map((a) => cartaoAcesso(a, a.id !== state.usuario.id)).join('') : '<p class="vazio">Ninguém neste time ainda.</p>';
      $$('[data-copiar]', quadro).forEach((b) => { b.onclick = () => copiar(textoPessoa(lista.find((a) => a.id === b.dataset.copiar)), 'Login copiado'); });
      $$('[data-gerar]', quadro).forEach((b) => { b.onclick = () => {
        const a = lista.find((x) => x.id === b.dataset.gerar); if (!confirm(`Sortear uma senha nova para ${a.nome}? ${SAI}`)) return;
        enviando(b, 'Gerando…', async () => { a.senha = (await api(`/admin/usuarios/${a.id}/senha`, { method: 'POST', body: {} })).acesso.senha; })
          .then(() => { if (lista.includes(a)) desenhar(); toast('Senha nova pronta'); }, (x) => toast(x.message));
      }; });
    };
    const buscar = async () => {
      const vez = ++n; lista = []; tudo.disabled = true; state.loginsDe = sel.value;
      if (!sel.value) { quadro.innerHTML = '<p class="vazio">Escolha um time para ver os logins.</p>'; return; }
      quadro.innerHTML = '<p class="vazio">Carregando…</p>';
      try { const j = await api(`/admin/acessos?equipe=${encodeURIComponent(sel.value)}`); if (vez !== n) return; lista = j.acessos; desenhar(); }
      catch (x) { if (vez === n) quadro.innerHTML = `<p class="vazio">${esc(x.message)}</p>`; }
    };
    sel.onchange = buscar; buscar(); sel.focus();
    f.onsubmit = (e) => { e.preventDefault(); if (lista.length) copiar(textoTime(nome(), lista), `Logins de ${nome()} copiados`); };
  }
  async function carregarAdmin(){ const j=await api('/admin'); state.admin=j; state.cadastros_pendentes=(j.cadastros||[]).length; render(); }
  function bind() {
    $$('[data-auth-mode]').forEach(b=>b.onclick=()=>{state.authNome=$('#auth-nome').value;state.authMode=b.dataset.authMode;state.cadastroOk='';render()});
    const login=$('#login'); if(login) login.onsubmit=e=>{e.preventDefault();const corpo=formObj(login);enviando(botaoDe(login),'Entrando…',async()=>{const j=await api('/login',{method:'POST',body:corpo});state.token=j.token;localStorage.setItem(tokenKey,j.token);login.classList.add('rasgou');await new Promise(r=>setTimeout(r,320));await carregar()}).catch(x=>{login.classList.remove('rasgou');erro(login,x)})};
    const cadastro=$('#cadastro'); if(cadastro) cadastro.onsubmit=e=>{e.preventDefault();const corpo=formObj(cadastro);enviando(botaoDe(cadastro),'Enviando…',async()=>{const j=await api('/cadastro',{method:'POST',body:corpo});state.authMode='login';state.authNome=corpo.nome;state.cadastroOk=j.mensagem;render()}).catch(x=>erro(cadastro,x))};
    const denovo=$('#tentar-de-novo'); if(denovo) denovo.onclick=()=>enviando(denovo,'Conectando…',carregar);
    const sair=$('#logout'); if(sair) sair.onclick=()=>{if(streamAbort)streamAbort.abort();fetch('/api/framyo/logout',{method:'POST',headers:{Authorization:`Bearer ${state.token}`}}).catch(()=>{});localStorage.removeItem(tokenKey);state={...state,token:null,usuario:null,detalhe:null,publica:null,semLink:''};history.replaceState({},'',raizTasky || '/');render()};
    const menu=$('#menu'); if(menu) menu.onclick=()=>{state.side=!state.side;render()};
    const veu=$('#side-veil'); if(veu) veu.onclick=()=>{state.side=false;render()};
    $$('[data-nav]').forEach(b=>b.onclick=async()=>{state.aba=b.dataset.nav;state.side=false;state.filtro='todas';state.busca='';state.buscaHome='';if(state.aba==='config')await carregarAdmin();else render()});
    $$('[data-filter]').forEach(b=>b.onclick=()=>{state.filtro=b.dataset.filter;render()});
    const limite=$('#completed-limit'); if(limite) limite.onchange=()=>{state.concluidasN=Number(limite.value)||3;render()};
    $$('[data-visao]').forEach(b=>b.onclick=()=>{state.visao=b.dataset.visao;render()});
    const buscaHome=$('#busca-home'); if(buscaHome) buscaHome.oninput=()=>{state.buscaHome=buscaHome.value;$('#home-listas').innerHTML=listasDaHome();bind()};
    const recolher=$('#recolher'); if(recolher) recolher.onclick=()=>{state.recolhida=!state.recolhida;try{localStorage.setItem('tasky_lateral',state.recolhida?'recolhida':'aberta')}catch(_){}
      $('.shell').classList.toggle('recolhida',state.recolhida);const n=state.recolhida?'Expandir':'Recolher';recolher.title=`${n} menu`;recolher.setAttribute('aria-label',`${n} menu lateral`);recolher.setAttribute('aria-expanded',String(!state.recolhida))};
    const busca=$('#search'); if(busca) busca.oninput=()=>{state.busca=busca.value;$('#task-list').innerHTML=listaTasks(filtradas(state.tarefas));bind()};
    $$('[data-open]').forEach(x=>{x.onclick=()=>abrir(x.dataset.open);if(x.tagName!=='BUTTON')x.onkeydown=e=>{if(e.key==='Enter'&&e.target===x)abrir(x.dataset.open)}});
    // O endereço leva a sessão de volta: dentro do FramePlus ela pode não sobreviver ao recarregamento.
    const rec=$('#recarregar'); if(rec) rec.onclick=()=>{rec.disabled=true;rec.classList.add('girando');history.replaceState({},'',`${location.pathname}#frameplus_token=${encodeURIComponent(state.token)}`);location.reload()};
    const entrar=$('#entrar'); if(entrar) entrar.onclick=()=>{state.publica=null;render();$('#login input')?.focus()};
    const nova=$('#new-task'); if(nova) nova.onclick=()=>abrirModal();
    $$('[data-close]').forEach(x=>x.onclick=()=>x.closest('.modal-wrap')?.remove());
    // Troca de guia sem refazer a tela: nada do que foi digitado se perde.
    $$('[data-guia]').forEach(b=>b.onclick=()=>{state.guia=b.dataset.guia;$$('[data-guia]').forEach(x=>x.setAttribute('aria-selected',String(x===b)));$$('.tv-painel').forEach(x=>{x.hidden=x.id!==`painel-${state.guia}`});const c=$('.tv .chat');if(state.guia==='chat'&&c)c.scrollTop=c.scrollHeight});
    $$('[data-close-detail]').forEach(x=>x.onclick=fecharFicha);
    const fundo=$('#drawer'); if(fundo) fundo.onmousedown=e=>{if(e.target===fundo)fecharFicha()};
    // O cadastro veste a cor do time escolhido.
    const destino=$('#task-destination'); if(destino) destino.onchange=()=>{const cor=destino.value?timeInfo(destino.value).cor:'#cfcabb',f=$('#task-form');f.style.setProperty('--team',cor);f.style.setProperty('--tinta',tintaPara(cor))};
    const tipo=$('#tipo-select'); if(tipo){const q=()=>{const pede=tipo.selectedOptions[0]?.dataset.qtd==='true',campo=$('#qtd-field input');$('#qtd-field').style.display=pede?'block':'none';campo.disabled=!pede;campo.required=pede;$('#task-modal-title').textContent=tipo.value?tipo.selectedOptions[0].textContent:'Nova task'};tipo.onchange=q;q()}
    $$('[data-edit-task]').forEach(b=>b.onclick=()=>abrirModal(state.detalhe,true));
    const tf=$('#task-form'); if(tf)tf.onsubmit=e=>{
      e.preventDefault(); const id=tf.dataset.edit,corpo=formObj(tf); $('.error',tf)?.remove();
      enviando(botaoDe(tf),id?'Salvando…':'Enviando…',async(completar)=>{
        const j=await api(id?`/tarefas/${id}`:'/tarefas',{method:id?'PUT':'POST',body:corpo});
        await completar(); tf.closest('.modal-wrap').remove();
        toast(id?'Task atualizada':`${j.tarefa.codigo} enviada para ${j.tarefa.time.nome}`);
        state.detalhe=j.tarefa; if(!id)history.pushState({},'',`${raizTasky}/t/${j.tarefa.slug}`);
        state.tarefas=[j.tarefa,...state.tarefas.filter(t=>t.id!==j.tarefa.id)].sort((a,b)=>new Date(b.criado_em)-new Date(a.criado_em));
        render(); atualizarAoVivo();
      }).catch(x=>{if(tf.isConnected){erro(tf,x);$('.tv-corpo',tf).scrollTop=0}else toast(x.message)});
    };
    $$('[data-share]').forEach(b=>b.onclick=async()=>{try{const t=state.detalhe||state.publica;await copiarTexto(shareUrl(t));toast('Link copiado')}catch(x){toast(x.message)}});
    $$('[data-copy-assets]').forEach(b=>b.onclick=async()=>{try{await copiarTexto(b.dataset.copyAssets);toast('Caminho dos assets copiado')}catch(x){toast(x.message)}});
    $$('[data-copy-drive]').forEach(b=>b.onclick=async()=>{try{await copiarTexto(b.dataset.copyDrive);toast('Link do Drive copiado')}catch(x){toast(x.message)}});
    $$('[data-claim]').forEach(b=>b.onclick=e=>{e.stopPropagation();resgatar(b)});
    $$('[data-transferir]').forEach(b=>b.onclick=()=>{const s=$('#transferir-para');if(!s.value){toast('Escolha para quem transferir');s.focus();return}const nome=s.selectedOptions[0].textContent,responsavel_id=s.value;enviando(b,'Transferindo…',async()=>{await api(`/tarefas/${b.dataset.transferir}/transferir`,{method:'POST',body:{responsavel_id}});await recarregar(true);toast(`Task transferida para ${nome}`)}).catch(x=>toast(x.message))});
    $$('[data-concluir]').forEach(b=>b.onclick=()=>enviando(b,'Concluindo…',async()=>{await api(`/tarefas/${b.dataset.concluir}`,{method:'PUT',body:{status:'concluida'}});await recarregar(true);toast('Task concluída')}).catch(x=>toast(x.message)));
    $$('[data-delete]').forEach(b=>b.onclick=async()=>{if(!confirm('Excluir esta task? A pasta e os arquivos no Drive serão preservados.'))return;try{await api(`/tarefas/${b.dataset.delete}`,{method:'DELETE'});state.detalhe=null;history.pushState({},'',raizTasky || '/');await recarregar(false);toast('Task excluída')}catch(x){toast(x.message)}});
    const situacao=$('#status-task'); if(situacao) situacao.onchange=async e=>{try{await api(`/tarefas/${e.target.dataset.id}`,{method:'PUT',body:{status:e.target.value}});await recarregar(true);toast('Situação atualizada')}catch(x){toast(x.message);render()}};
    $$('[data-save-final]').forEach(b=>b.onclick=()=>enviando(b,'Salvando…',async()=>{await api(`/tarefas/${b.dataset.saveFinal}`,{method:'PUT',body:{final_url:$('#final-url').value}});await recarregar(true);toast('Link final salvo')}).catch(x=>toast(x.message)));
    $$('.media-play').forEach(b=>b.onclick=()=>{const v=b.previousElementSibling;b.remove();v.controls=true;v.focus();v.play().catch(()=>{})});
    $$('[data-refresh-files]').forEach(b=>b.onclick=()=>enviando(b,'Buscando…',async()=>{const j=await api(`/tarefas/${b.dataset.refreshFiles}/arquivos`,{method:'POST'});state.detalhe=j.tarefa;render();toast('Arquivos atualizados')}).catch(x=>toast(x.message)));
    const chat=$('#chat-form');if(chat)chat.onsubmit=e=>{e.preventDefault();const o=formObj(chat),id=chat.dataset.id;if(!o.mensagem.trim())return;enviando(botaoDe(chat),'Enviando…',async()=>{await api(`/tarefas/${id}/mensagens`,{method:'POST',body:o});const campo=$('#chat-form input[name="mensagem"]');if(campo&&campo.value===o.mensagem)campo.value='';await recarregar(true)}).catch(x=>toast(x.message))};
    $$('[data-user-team]').forEach(s=>s.onchange=async()=>{try{await api(`/admin/usuarios/${s.dataset.userTeam}`,{method:'PUT',body:{equipe:s.value}});toast('Time atualizado');state.admin=await api('/admin')}catch(x){toast(x.message)}});
    $$('[data-user-admin]').forEach(b=>b.onclick=async()=>{try{await api(`/admin/usuarios/${b.dataset.userAdmin}`,{method:'PUT',body:{admin:b.dataset.admin!=='true'}});await carregarAdmin();toast('Permissão atualizada')}catch(x){toast(x.message)}});
    $$('[data-acesso]').forEach(b=>b.onclick=()=>verAcesso(b.dataset.acesso).catch(x=>toast(x.message)));
    if($('#novo-usuario'))$('#novo-usuario').onclick=novoUsuario;
    if($('#logins-time'))$('#logins-time').onclick=loginsDoTime;
    $$('[data-remove-user]').forEach(b=>b.onclick=async()=>{if(!confirm('Remover o acesso deste membro ao Tasky?'))return;try{await api(`/admin/usuarios/${b.dataset.removeUser}`,{method:'PUT',body:{ativo:false}});await carregarAdmin();toast('Membro removido')}catch(x){toast(x.message)}});
    // O cadastro sai da lista e do aviso assim que o servidor confirma; o resto da tela se atualiza depois.
    const resolver=(b,id,rotulo,pedir,pronto)=>{const linha=b.closest('.pending-user');$$('button,select',linha).forEach(x=>{if(x!==b)x.disabled=true});
      enviando(b,rotulo,async()=>{const j=await pedir();pedidoN++;if(state.admin){state.admin.cadastros=(state.admin.cadastros||[]).filter(c=>c.id!==id);if(j.usuario)state.admin.usuarios=[...state.admin.usuarios.filter(u=>u.id!==j.usuario.id),j.usuario];state.cadastros_pendentes=state.admin.cadastros.length}render();toast(pronto)})
        .catch(x=>{toast(x.message);$$('button,select',linha).forEach(y=>{y.disabled=false})}).then(atualizarAoVivo)};
    $$('[data-approve-user]').forEach(b=>b.onclick=()=>{const id=b.dataset.approveUser,equipe=$(`[data-pending-team="${id}"]`)?.value;if(!equipe)return toast('Escolha o time da pessoa');resolver(b,id,'Aprovando…',()=>api(`/admin/cadastros/${id}/aprovar`,{method:'POST',body:{equipe}}),'Cadastro aprovado')});
    $$('[data-reject-user]').forEach(b=>b.onclick=()=>{const id=b.dataset.rejectUser;if(confirm('Recusar este cadastro?'))resolver(b,id,'Recusando…',()=>api(`/admin/cadastros/${id}`,{method:'DELETE'}),'Cadastro recusado')});
    $$('[data-team-form]').forEach(f=>f.onsubmit=async e=>{e.preventDefault();try{await api(`/admin/times/${f.dataset.teamForm}`,{method:'PUT',body:formObj(f)});const inicio=await api('/inicio');Object.assign(state,inicio);state.admin=await api('/admin');render();toast('Cor e nome salvos')}catch(x){erro(f,x)}});
    $$('.color-control input[type="color"]').forEach(i=>i.oninput=()=>i.nextElementSibling.style.setProperty('--swatch',i.value));
    const nt=$('#novo-tipo');if(nt)nt.onsubmit=async e=>{e.preventDefault();const o=formObj(nt);o.pede_quantidade=!!nt.elements.pede_quantidade.checked;try{await api('/admin/tipos',{method:'POST',body:o});$('#novo-tipo')?.reset();await carregarAdmin();toast('Tipo adicionado')}catch(x){erro(nt,x)}};
    const ntime=$('#novo-time');if(ntime)ntime.onsubmit=async e=>{e.preventDefault();try{await api('/admin/times',{method:'POST',body:formObj(ntime)});$('#novo-time')?.reset();await carregarAdmin();toast('Time adicionado')}catch(x){erro(ntime,x)}};
    $$('[data-toggle-type]').forEach(b=>b.onclick=async()=>{try{await api(`/admin/tipos/${b.dataset.toggleType}`,{method:'PUT',body:{ativo:b.dataset.active!=='true'}});await carregarAdmin()}catch(x){toast(x.message)}});
  }
  window.addEventListener('keydown',(e)=>{if(e.key!=='Escape')return;const modal=$('#modal');if(modal){if(!$('[data-enviando]',modal))modal.remove();return}fecharFicha()});
  window.addEventListener('popstate',()=>{const m=location.pathname.match(/^\/(?:tasky\/)?t\/([^/]+)/);if(m&&state.token)abrir(m[1],false);else if(m)abrirPublica();else{state.detalhe=null;render()}});
  // O FramePlus pede para abrir a task do aviso clicado. Só abre uma task que a
  // pessoa já pode ver, então qualquer origem é inofensiva; o código é conferido.
  window.addEventListener('message',(e)=>{
    if(window.self===window.top||e.source!==window.parent||!e.data||e.data.tipo!=='tasky_abrir'||!/^[\w-]{4,40}$/.test(e.data.slug||''))return;
    const tentar=(n)=>{if(state.usuario){if($('#modal'))return toast('Termine ou feche o cadastro para ver a nova task.');abrir(e.data.slug)}else if(n)setTimeout(()=>tentar(n-1),300)};tentar(20);
  });
  setInterval(()=>{if(!state.usuario)return;$$('[data-clock]').forEach(el=>{const t=state.tarefas.find(x=>x.id===el.dataset.clock);if(t)el.childNodes[0].nodeValue=tempo(t)})},60000);
  carregar();
})();
