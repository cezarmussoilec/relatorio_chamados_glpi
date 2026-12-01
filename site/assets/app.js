(() => {
  "use strict";

  const DATA_URL = "data/current.json";
  const MANIFEST_URL = "data/manifest.json";
  const DEFAULT_POLL_SECONDS = 30;
  const COMBINED_BASE = "Entradas no período + Backlog da data final";
  const STATUS_COLORS = { Novo: "#168B46", Pendente: "#F2C94C", "Em atendimento": "#2F80ED", Planejado: "#7B61FF" };
  const PRIORITY_COLORS = { "Muito alta": "#10187E", Crítica: "#10187E", Alta: "#937EFB", Média: "#C9B3FF", Baixa: "#9EAADB", "Muito baixa": "#F0F0FF", "Não informada": "#A8B0AC" };
  const SATISFACTION_COLORS = { 5: "#168B46", 4: "#83BF25", 3: "#F2C94C", 2: "#F2994A", 1: "#D92D20" };

  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  let reportData = null;
  let manifestVersion = null;
  let pollSeconds = DEFAULT_POLL_SECONDS;
  let pollTimer = null;
  let loading = false;
  let followLatest = true;

  const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
  const fmt = value => value == null ? "—" : Number(value).toLocaleString("pt-BR", { maximumFractionDigits: 1 });
  const pct = value => value == null ? "—" : `${(Number(value) * 100).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}%`;
  const hrs = value => {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    const hours = Number(value), minutes = hours * 60;
    const decimals = Math.abs(minutes) > 0 && Math.abs(minutes) < 1 ? 2 : Math.abs(minutes) < 10 ? 1 : 0;
    return Math.abs(hours) < 1
      ? `${minutes.toLocaleString("pt-BR", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })} min`
      : `${hours.toLocaleString("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} h`;
  };
  const inside = (value, start, end) => Boolean(value && value >= start && value <= end);
  const dateBr = value => value ? new Date(`${value}T00:00:00`).toLocaleDateString("pt-BR") : "—";
  const dateTimeBr = value => value ? new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "—";

  const quantile = (values, probability) => {
    const numbers = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!numbers.length) return null;
    const position = (numbers.length - 1) * probability;
    const base = Math.floor(position), rest = position - base;
    return numbers[base + 1] === undefined ? numbers[base] : numbers[base] + rest * (numbers[base + 1] - numbers[base]);
  };
  const stats = values => {
    const numbers = values.filter(Number.isFinite);
    return {
      n: numbers.length,
      avg: numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : null,
      med: quantile(numbers, .5),
      p90: quantile(numbers, .9),
    };
  };
  const count = (items, key) => {
    const result = new Map();
    for (const item of items) {
      const label = key(item) || "Não informado";
      result.set(label, (result.get(label) || 0) + 1);
    }
    return [...result].map(([label, itemCount]) => ({ label, count: itemCount }))
      .sort((a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label), "pt-BR"));
  };

  function cards(items, extraClass = "") {
    return `<div class="cards${extraClass ? ` ${extraClass}` : ""}">${items.map(item => `
      <div class="card"><small>${escapeHtml(item[0])}</small><strong>${escapeHtml(item[1])}</strong><span>${escapeHtml(item[2] || "")}</span></div>
    `).join("")}</div>`;
  }

  function bars(items, limit = 12, colors = null) {
    const selected = items.slice(0, limit);
    const maximum = Math.max(...selected.map(item => item.count), 1);
    return selected.map(item => {
      const color = colors?.[item.label] || "var(--green2)";
      return `<div class="barrow"><span>${escapeHtml(item.label)}</span><div class="track"><div class="fill" style="width:${item.count / maximum * 100}%;background:${color}"></div></div><b>${fmt(item.count)}</b></div>`;
    }).join("");
  }

  function table(headers, rows) {
    return `<div class="table"><table><thead><tr>${headers.map(value => `<th>${escapeHtml(value)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(value => `<td>${escapeHtml(value)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  }

  function auditTable(rows) {
    return `<div class="table"><table><thead><tr><th>Registro</th><th>Situação</th><th>Quantidade</th></tr></thead><tbody>${rows.map(row => `<tr><td>${escapeHtml(row[0])}</td><td><span class="${row[1] ? "good" : "bad"}">${row[1] ? "Disponível" : "Indisponível"}</span></td><td>${escapeHtml(fmt(row[2]))}</td></tr>`).join("")}</tbody></table></div>`;
  }

  function pie(items, colors = null) {
    const fallback = ["#0b6b32", "#168b46", "#83bf25", "#4f8f63", "#9bd34c", "#7a8f80"];
    const total = items.reduce((sum, item) => sum + item.count, 0);
    if (!total) return '<p class="note">Não há chamados atualmente abertos para os filtros selecionados.</p>';
    let accumulated = 0;
    const itemColor = (item, index) => colors?.[item.label] || fallback[index % fallback.length];
    const stops = items.map((item, index) => {
      const start = accumulated;
      accumulated += item.count / total * 100;
      return `${itemColor(item, index)} ${start}% ${accumulated}%`;
    }).join(",");
    return `<div class="pie-wrap"><div class="pie-disc" style="background:conic-gradient(${stops})"></div><div class="pie-legend">${items.map((item, index) => `
      <div class="pie-item"><i class="pie-swatch" style="background:${itemColor(item, index)}"></i><span>${escapeHtml(item.label)}</span><b>${fmt(item.count)} · ${pct(item.count / total)}</b></div>
    `).join("")}</div></div>`;
  }

  function calculate(start, end, group, technician, mode) {
    const filtered = reportData.tickets.filter(ticket =>
      (group === "Todos" || ticket.group === group) &&
      (technician === "Todos" || (ticket.technicians || []).includes(technician))
    );
    const entries = filtered.filter(ticket => inside(ticket.created_date, start, end));
    const solved = filtered.filter(ticket => inside(ticket.solved_date, start, end));
    const closed = filtered.filter(ticket => inside(ticket.closed_date, start, end));
    const backlog = filtered.filter(ticket => ticket.created_date && ticket.created_date <= end && (!ticket.solved_date || ticket.solved_date > end));
    const prior = filtered.filter(ticket => ticket.created_date && ticket.created_date < start && (!ticket.solved_date || ticket.solved_date >= start));
    const combined = filtered.filter(ticket => ticket.created_date && ticket.created_date <= end && (ticket.created_date >= start || !ticket.solved_date || ticket.solved_date > end));
    const base = mode === COMBINED_BASE ? combined : entries;
    const sla = base.filter(ticket => ticket.sla_compliant !== null);
    const ola = base.filter(ticket => ticket.ola_compliant !== null);
    const answers = base.filter(ticket => ticket.satisfaction_answered && Number.isFinite(ticket.satisfaction));
    const surveys = base.filter(ticket => ticket.satisfaction !== null || ticket.satisfaction_answered);
    const groups = count(base, ticket => ticket.group).map(item => {
      const groupTickets = base.filter(ticket => ticket.group === item.label);
      const eligible = groupTickets.filter(ticket => ticket.sla_compliant !== null);
      const solvedGroup = groupTickets.filter(ticket => ticket.solved_at);
      return {
        group: item.label,
        created: item.count,
        solved: solvedGroup.length,
        open: groupTickets.filter(ticket => [1, 2, 3, 4].includes(ticket.status_id)).length,
        sla: eligible.length ? eligible.filter(ticket => ticket.sla_compliant).length / eligible.length : null,
        med: stats(solvedGroup.map(ticket => ticket.solution_hours)).med,
      };
    });
    const open = base.filter(ticket => ![5, 6].includes(ticket.status_id));
    const backlogOpen = backlog.filter(ticket => ![5, 6].includes(ticket.status_id));
    const endMillis = Date.parse(`${end}T23:59:59-03:00`);
    const ageDays = ticket => Math.max(0, (endMillis - Date.parse(`${String(ticket.created_at).replace(" ", "T")}-03:00`)) / 864e5);
    const backlogAges = backlog.map(ageDays);
    const oldest = [...backlog].sort((a, b) => ageDays(b) - ageDays(a)).slice(0, 10);
    const ageBands = [["Até 1 dia", -1, 1], ["2 a 3 dias", 1, 3], ["4 a 7 dias", 3, 7], ["8 a 15 dias", 7, 15], ["16 a 30 dias", 15, 30], ["Mais de 30 dias", 30, Infinity]]
      .map(([label, minimum, maximum]) => ({ label, count: backlog.filter(ticket => ageDays(ticket) > minimum && ageDays(ticket) <= maximum).length }));
    const solutionBands = [["Até 1 h", 0, 1], ["1 a 4 h", 1, 4], ["4 a 8 h", 4, 8], ["8 a 24 h", 8, 24], ["1 a 3 dias", 24, 72], ["Mais de 3 dias", 72, Infinity]]
      .map(([label, minimum, maximum]) => ({ label, count: base.filter(ticket => Number.isFinite(ticket.solution_hours) && ticket.solution_hours > minimum && ticket.solution_hours <= maximum).length }));
    return {
      mode, base, entries, solved, closed, backlog, prior, oldest, backlogAges, sla, ola, answers, surveys, groups, ageBands, solutionBands,
      dist: {
        category: count(base, ticket => ticket.category),
        backlogStatus: count(backlogOpen, ticket => ticket.status),
        type: count(base, ticket => ticket.type),
        priority: count(base, ticket => ticket.priority),
        source: count(base, ticket => ticket.group_source),
        request: count(base, ticket => ticket.request_type),
        openStatus: count(open, ticket => ticket.status),
      },
      service: {
        sla: sla.length ? sla.filter(ticket => ticket.sla_compliant).length / sla.length : null,
        ola: ola.length ? ola.filter(ticket => ticket.ola_compliant).length / ola.length : null,
        slaBreach: stats(sla.filter(ticket => !ticket.sla_compliant).map(ticket => ticket.sla_breach_hours)),
        olaBreach: stats(ola.filter(ticket => !ticket.ola_compliant).map(ticket => ticket.ola_breach_hours)),
        first: stats(base.map(ticket => ticket.take_into_account_hours)),
        solution: stats(base.filter(ticket => ticket.solved_at).map(ticket => ticket.solution_hours)),
        wait: stats(base.map(ticket => ticket.waiting_hours)),
        waitShare: stats(base.map(ticket => ticket.waiting_share)),
      },
      overdue: backlog.filter(ticket => ticket.sla_deadline && ticket.sla_deadline.slice(0, 10) <= end).length,
      quality: {
        category: base.length ? base.filter(ticket => ticket.category_id > 0).length / base.length : null,
        technician: base.length ? base.filter(ticket => ticket.assigned_technician).length / base.length : null,
        group: base.length ? base.filter(ticket => ticket.group !== "Sem grupo inferido").length / base.length : null,
        conflicts: base.filter(ticket => ticket.group_conflict).length,
        asset: base.length ? base.filter(ticket => ticket.linked_asset).length / base.length : null,
        rework: base.filter(ticket => ticket.solutions > 1).length,
        firstContact: base.length ? base.filter(ticket => ticket.solved_at && ticket.solutions === 1 && ticket.followups <= 1).length / base.length : null,
        tasks: base.filter(ticket => ticket.tasks > 0).length,
        problems: base.reduce((sum, ticket) => sum + ticket.problem_links, 0),
        changes: base.reduce((sum, ticket) => sum + ticket.change_links, 0),
        costs: base.reduce((sum, ticket) => sum + ticket.cost_records, 0),
      },
      experience: {
        average: answers.length ? answers.reduce((sum, ticket) => sum + ticket.satisfaction, 0) / answers.length : null,
        response: surveys.length ? answers.length / surveys.length : null,
        answered: answers.length,
        surveys: surveys.length,
        distribution: count(answers, ticket => String(ticket.satisfaction)),
      },
    };
  }

  function trend(tickets, start, end) {
    const days = Math.round((Date.parse(end) - Date.parse(start)) / 864e5) + 1;
    const mode = days <= 62 ? "day" : days <= 400 ? "week" : "month";
    const values = new Map();
    const key = value => {
      const date = new Date(`${value}T00:00:00Z`);
      if (mode === "day") return value;
      if (mode === "month") return value.slice(0, 7);
      date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
      return date.toISOString().slice(0, 10);
    };
    for (const ticket of tickets) {
      if (inside(ticket.created_date, start, end)) {
        const bucket = key(ticket.created_date), row = values.get(bucket) || [0, 0];
        row[0] += 1; values.set(bucket, row);
      }
      if (inside(ticket.solved_date, start, end)) {
        const bucket = key(ticket.solved_date), row = values.get(bucket) || [0, 0];
        row[1] += 1; values.set(bucket, row);
      }
    }
    const rows = [...values].sort();
    if (!rows.length) return '<p class="note">Não há eventos no período selecionado.</p>';
    const width = 1000, height = 210, left = 46, right = 18, top = 15, bottom = 28;
    const maximum = Math.max(...rows.flatMap(row => row[1]), 1);
    const px = index => left + (rows.length === 1 ? (width - left - right) / 2 : index * (width - left - right) / (rows.length - 1));
    const py = value => top + (height - top - bottom) * (1 - value / maximum);
    const points = series => rows.map((row, index) => `${px(index).toFixed(1)},${py(row[1][series]).toFixed(1)}`).join(" ");
    const grid = [0, .25, .5, .75, 1].map(ratio => `<line class="trend-grid" x1="${left}" y1="${py(maximum * ratio)}" x2="${width - right}" y2="${py(maximum * ratio)}"></line><text x="${left - 8}" y="${py(maximum * ratio) + 4}" text-anchor="end" fill="currentColor" font-size="11">${Math.round(maximum * ratio)}</text>`).join("");
    const dots = series => rows.map((row, index) => `<circle class="trend-point ${series ? "solutions" : "entries"}" cx="${px(index)}" cy="${py(row[1][series])}" r="3"><title>${escapeHtml(row[0])}: ${row[1][series]} ${series ? "soluções" : "entradas"}</title></circle>`).join("");
    return `<div class="axis-label y">Eixo Y: quantidade de chamados</div><svg class="trend-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Linhas de entradas e soluções ao longo do período">${grid}<polyline class="trend-line entries" points="${points(0)}"></polyline><polyline class="trend-line solutions" points="${points(1)}"></polyline>${dots(0)}${dots(1)}</svg><div class="axis-label">Eixo X: ${escapeHtml(rows[0][0])} a ${escapeHtml(rows[rows.length - 1][0])}</div><div class="legend"><i class="dot"></i>Entradas <i class="dot s"></i>Soluções. Agrupamento ${mode === "day" ? "diário" : mode === "week" ? "semanal" : "mensal"}.</div>`;
  }

  function render() {
    if (!reportData) return;
    let start = $("#start").value, end = $("#end").value;
    const group = $("#group").value, technician = $("#technician").value, mode = $("#analysisBase").value;
    if (start < reportData.bounds.min_date) start = reportData.bounds.min_date;
    if (end > reportData.bounds.max_date) end = reportData.bounds.max_date;
    if (start > end) {
      showError("A data inicial deve ser anterior à data final.");
      return;
    }
    hideError();
    $("#start").value = start; $("#end").value = end;
    followLatest = end === reportData.bounds.max_date;
    const result = calculate(start, end, group, technician, mode);
    const delta = result.entries.length - result.solved.length;
    const groupTickets = reportData.tickets.filter(ticket => (group === "Todos" || ticket.group === group) && (technician === "Todos" || (ticket.technicians || []).includes(technician)));
    const newPending = result.backlog.filter(ticket => inside(ticket.created_date, start, end)).length;
    const inheritedFinal = result.backlog.filter(ticket => ticket.created_date < start).length;
    const combinedMode = mode === COMBINED_BASE;
    const overviewCards = combinedMode ? [
      ["Chamados na base", fmt(result.base.length), "união sem duplicidade"], ["Entradas no período", fmt(result.entries.length), "data de abertura"],
      ["Backlog final", fmt(result.backlog.length), `${result.overdue} vencidos`], ["Backlog herdado no final", fmt(inheritedFinal), "abertos antes do período"],
      ["Cumprimento SLA", pct(result.service.sla), `${result.sla.length} elegíveis`], ["Mediana solução", hrs(result.service.solution.med), `P90 ${hrs(result.service.solution.p90)}`],
      ["Cumprimento OLA", pct(result.service.ola), `${result.ola.length} elegíveis`], ["1º atendimento mediano", hrs(result.service.first.med), "base combinada"],
      ["Grupo identificado", pct(result.quality.group), `sobre ${fmt(result.base.length)} chamados`], ["Técnico atribuído", pct(result.quality.technician), "cobertura"],
      ["Ativo vinculado", pct(result.quality.asset), "cobertura"], ["Conflitos de grupo", fmt(result.quality.conflicts), "fontes divergentes"],
    ] : [
      ["Entradas no período", fmt(result.entries.length), "data de abertura"], ["Solucionados", fmt(result.solved.length), "evento no período"],
      ["Backlog final", fmt(result.backlog.length), `${result.overdue} vencidos`], ["Cumprimento SLA", pct(result.service.sla), `${result.sla.length} elegíveis`],
      ["Mediana solução", hrs(result.service.solution.med), `P90 ${hrs(result.service.solution.p90)}`], ["Grupo identificado", pct(result.quality.group), `sobre ${fmt(result.entries.length)} chamados do período`],
      ["Fluxo líquido", `${delta > 0 ? "+" : ""}${fmt(delta)}`, "entradas menos soluções"], ["Cumprimento OLA", pct(result.service.ola), `${result.ola.length} elegíveis`],
      ["1º atendimento mediano", hrs(result.service.first.med), "chamados do período"], ["Solução no primeiro contato", pct(result.quality.firstContact), "indicador exploratório"],
      ["Ativo vinculado", pct(result.quality.asset), "cobertura"], ["Satisfação", result.experience.average == null ? "—" : `${fmt(result.experience.average)}/5`, `${result.experience.answered} respostas`],
    ];
    $("#period-note").textContent = `${dateBr(start)} a ${dateBr(end)} · ${mode} · ${group} · ${technician} · ${result.base.length} chamados na base`;
    $("#p0").innerHTML = cards(overviewCards, "overview-cards") + `<div class="panel overview-trend"><h2>Entrada e solução</h2>${trend(groupTickets, start, end)}</div>`;

    const oldestRows = result.oldest.map(ticket => [ticket.id, ticket.title, dateBr(ticket.created_date), Math.max(0, Math.floor((Date.parse(`${end}T23:59:59-03:00`) - Date.parse(`${String(ticket.created_at).replace(" ", "T")}-03:00`)) / 864e5)), ticket.status, ticket.priority, ticket.category, (ticket.technicians || []).join(" | ") || "Sem técnico", ticket.group]);
    const demandCards = combinedMode ? [
      ["Base combinada", fmt(result.base.length), "união sem duplicidade"], ["Entradas", fmt(result.entries.length), "criadas no período"], ["Backlog final", fmt(result.backlog.length), "na data final"],
      ["Backlog herdado no final", fmt(inheritedFinal), "abertos antes do período"], ["Backlog vencido", fmt(result.overdue), "na data final"], ["Novas pendências", fmt(newPending), "entradas ainda no backlog"],
    ] : [
      ["Entrada", fmt(result.entries.length), "criados no período"], ["Saída", fmt(result.solved.length), "solucionados no período"], ["Fechados", fmt(result.closed.length), "eventos no período"],
      ["Backlog inicial", fmt(result.prior.length), "na data inicial"], ["Backlog final", fmt(result.backlog.length), "na data final"], ["Variação", `${result.backlog.length - result.prior.length > 0 ? "+" : ""}${fmt(result.backlog.length - result.prior.length)}`, "backlog"],
    ];
    $("#p1").innerHTML = cards(demandCards) + `<div class="grid2"><div class="panel"><h2>Chamados abertos por status</h2>${pie(result.dist.backlogStatus, STATUS_COLORS)}</div><div class="panel"><h2>Idade dos chamados em aberto</h2>${bars(result.ageBands) || '<p class="note">Não há backlog na data final para os filtros selecionados.</p>'}</div></div><div class="panel" style="margin-top:14px"><h2>10 chamados há mais tempo sem solução</h2><div class="oldest">${table(["ID", "Título", "Abertura", "Idade (dias)", "Status", "Prioridade", "Categoria", "Técnico", "Grupo"], oldestRows)}</div></div><div class="panel" style="margin-top:14px"><h2>Tipo e origem</h2>${table(["Dimensão", "Item", "Chamados"], result.dist.type.map(item => ["Tipo", item.label, fmt(item.count)]).concat(result.dist.request.map(item => ["Origem", item.label, fmt(item.count)])))}</div>`;
    $("#p2").innerHTML = cards([
      ["SLA", pct(result.service.sla), `${result.sla.length} elegíveis`], ["OLA", pct(result.service.ola), `${result.ola.length} elegíveis`], ["Backlog vencido", fmt(result.overdue), "na data final"],
      ["Mediana 1º atendimento", hrs(result.service.first.med), `P90 ${hrs(result.service.first.p90)}`], ["Mediana solução", hrs(result.service.solution.med), `P90 ${hrs(result.service.solution.p90)}`], ["Espera no ciclo", pct(result.service.waitShare.med), `P90 ${pct(result.service.waitShare.p90)}`],
    ]) + `<div class="grid2"><div class="panel"><h2>Tempo de solução dos chamados</h2>${bars(result.solutionBands)}</div><div class="panel"><h2>Tempos do ciclo</h2>${table(["Tempo", "Média", "Mediana", "P90"], [["Primeiro atendimento", hrs(result.service.first.avg), hrs(result.service.first.med), hrs(result.service.first.p90)], ["Solução", hrs(result.service.solution.avg), hrs(result.service.solution.med), hrs(result.service.solution.p90)], ["Espera", hrs(result.service.wait.avg), hrs(result.service.wait.med), hrs(result.service.wait.p90)]])}</div></div><div class="panel" style="margin-top:14px"><h2>Violações de prazo</h2>${table(["Indicador", "SLA", "OLA"], [["Quantidade", result.service.slaBreach.n, result.service.olaBreach.n], ["Média excedida", hrs(result.service.slaBreach.avg), hrs(result.service.olaBreach.avg)], ["Mediana", hrs(result.service.slaBreach.med), hrs(result.service.olaBreach.med)], ["P90", hrs(result.service.slaBreach.p90), hrs(result.service.olaBreach.p90)]])}</div>`;
    $("#p3").innerHTML = cards([
      ["Categorização", pct(result.quality.category), "cobertura"], ["Técnico atribuído", pct(result.quality.technician), "cobertura"], ["Grupo identificado", pct(result.quality.group), "do total da base"],
      ["Primeiro contato", pct(result.quality.firstContact), "proxy"], ["Soluções múltiplas", fmt(result.quality.rework), "proxy de retrabalho"], ["Com tarefas", fmt(result.quality.tasks), "chamados"],
    ]) + `<div class="grid2"><div class="panel"><h2>Categorias</h2>${bars(result.dist.category, 15)}</div><div class="panel"><h2>Prioridades</h2>${bars(result.dist.priority, 8, PRIORITY_COLORS)}<p class="note">Solução no primeiro contato é um indicador exploratório.</p></div></div>`;
    $("#p4").innerHTML = cards([
      ["Satisfação média", result.experience.average == null ? "—" : `${fmt(result.experience.average)}/5`, `${result.experience.answered} respostas`], ["Taxa de resposta", pct(result.experience.response), `${result.experience.surveys} pesquisas`],
      ["Ativo vinculado", pct(result.quality.asset), "cobertura"], ["Problemas vinculados", fmt(result.quality.problems), "registros"], ["Mudanças vinculadas", fmt(result.quality.changes), "registros"], ["Custos registrados", fmt(result.quality.costs), "registros"],
    ]) + `<div class="grid2"><div class="panel"><h2>Distribuição da satisfação</h2>${bars([...result.experience.distribution].sort((a, b) => Number(b.label) - Number(a.label)), 5, SATISFACTION_COLORS) || '<p class="note">Sem respostas no período.</p>'}</div><div class="panel"><h2>Qualidade operacional</h2>${table(["Indicador", "Resultado"], [["Chamados com ativo", pct(result.quality.asset)], ["Retrabalho exploratório", fmt(result.quality.rework)], ["Problemas vinculados", fmt(result.quality.problems)], ["Mudanças vinculadas", fmt(result.quality.changes)], ["Custos registrados", fmt(result.quality.costs)]])}</div></div>`;
    $("#p5").innerHTML = `<div class="panel"><h2>Cobertura da API</h2>${auditTable(reportData.endpoints.filter(endpoint => endpoint.itemtype !== "TicketValidation").map(endpoint => [endpoint.label, endpoint.supported, endpoint.count]))}</div>`;
    persistFilters();
  }

  function filtersFromUrl() {
    const params = new URLSearchParams(location.search);
    return {
      start: params.get("inicio"), end: params.get("fim"), base: params.get("base"),
      group: params.get("grupo"), technician: params.get("tecnico"), tab: params.get("aba"),
    };
  }

  function persistFilters() {
    if (!reportData) return;
    const params = new URLSearchParams();
    params.set("inicio", $("#start").value); params.set("fim", $("#end").value);
    if ($("#analysisBase").value !== "Entradas no período") params.set("base", "combinada");
    if ($("#group").value !== "Todos") params.set("grupo", $("#group").value);
    if ($("#technician").value !== "Todos") params.set("tecnico", $("#technician").value);
    const activeTab = $(".tab.active")?.dataset.pane;
    if (activeTab && activeTab !== "p0") params.set("aba", activeTab);
    history.replaceState(null, "", `${location.pathname}?${params.toString()}`);
  }

  function configureControls(previousBounds = null) {
    const bounds = reportData.bounds, url = filtersFromUrl();
    const previousEnd = $("#end").value;
    const shouldFollow = !previousBounds || followLatest || previousEnd === previousBounds.max_date;
    $("#start").min = bounds.min_date; $("#start").max = bounds.max_date;
    $("#end").min = bounds.min_date; $("#end").max = bounds.max_date;
    if (!previousBounds) {
      $("#start").value = url.start && url.start >= bounds.min_date ? url.start : bounds.default_start;
      $("#end").value = url.end && url.end <= bounds.max_date ? url.end : bounds.default_end;
      $("#analysisBase").value = url.base === "combinada" ? COMBINED_BASE : "Entradas no período";
      $("#group").value = ["Infraestrutura", "Desenvolvimento"].includes(url.group) ? url.group : "Todos";
    } else if (shouldFollow) {
      $("#start").value = bounds.default_start;
      $("#end").value = bounds.default_end;
    }
    const selectedTechnician = !previousBounds ? url.technician : $("#technician").value;
    const names = [...new Set(reportData.tickets.flatMap(ticket => ticket.technicians || []).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR"));
    $("#technician").replaceChildren(new Option("Todos", "Todos"), ...names.map(name => new Option(name, name)));
    $("#technician").value = names.includes(selectedTechnician) ? selectedTechnician : "Todos";
    $$("#start,#end,#analysisBase,#group,#technician,#reset").forEach(control => { control.disabled = false; });
    if (!previousBounds && url.tab && $(`.tab[data-pane="${CSS.escape(url.tab)}"]`)) activateTab(url.tab);
  }

  function validateData(data) {
    if (!data || !Array.isArray(data.tickets) || !data.bounds || !Array.isArray(data.endpoints)) {
      throw new Error("A fotografia publicada possui estrutura inválida.");
    }
  }

  async function fetchJson(url) {
    const separator = url.includes("?") ? "&" : "?";
    const response = await fetch(`${url}${separator}_=${Date.now()}`, { cache: "no-store", credentials: "same-origin" });
    if (!response.ok) throw new Error(`HTTP ${response.status} ao consultar ${url}`);
    return response.json();
  }

  async function loadData(version = null, manifest = null) {
    if (loading) return;
    loading = true;
    try {
      const dataUrl = manifest?.data_url || DATA_URL;
      const incoming = await fetchJson(dataUrl);
      validateData(incoming);
      const previousBounds = reportData?.bounds || null;
      reportData = incoming;
      manifestVersion = version || manifest?.version || incoming.collected_at || incoming.generated_at || String(Date.now());
      document.documentElement.dataset.reportVersion = manifestVersion;
      configureControls(previousBounds);
      render();
      updateSyncStatus(manifest || { collected_at: incoming.collected_at, status: "success" });
      hideError();
    } catch (error) {
      showError(`Não foi possível carregar a fotografia do relatório. ${error.message}`);
      updateSyncStatus({ status: "error", message: "Falha ao carregar dados" });
    } finally {
      loading = false;
    }
  }

  async function pollManifest(initial = false) {
    try {
      const manifest = await fetchJson(MANIFEST_URL);
      pollSeconds = Number(manifest.browser_poll_seconds) || DEFAULT_POLL_SECONDS;
      if (initial || !reportData || manifest.version !== manifestVersion) {
        await loadData(manifest.version, manifest);
      } else {
        updateSyncStatus(manifest);
      }
    } catch (error) {
      if (initial && !reportData) await loadData();
      else updateSyncStatus({ status: "error", message: "Não foi possível verificar novas atualizações" });
    } finally {
      schedulePoll();
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => pollManifest(false), Math.max(10, pollSeconds) * 1000);
  }

  function updateSyncStatus(manifest) {
    const status = manifest.status || "success";
    const dot = $("#sync-dot");
    dot.className = `sync-dot ${status === "success" ? "ok" : status === "error" ? "error" : ""}`;
    const collected = manifest.collected_at || reportData?.collected_at;
    $("#sync-status").textContent = status === "success"
      ? `Dados coletados em ${dateTimeBr(collected)} · verificação automática a cada ${pollSeconds}s`
      : (manifest.message || "Atualização temporariamente indisponível; mantendo a última fotografia válida");
  }

  function showError(message) {
    const banner = $("#error-banner");
    banner.textContent = message;
    banner.hidden = false;
  }
  function hideError() { $("#error-banner").hidden = true; }

  function activateTab(paneId) {
    $$(".tab").forEach(tab => tab.classList.toggle("active", tab.dataset.pane === paneId));
    $$(".pane").forEach(pane => pane.classList.toggle("active", pane.id === paneId));
    persistFilters();
  }

  function initializeUi() {
    $$(".tab").forEach(tab => tab.addEventListener("click", () => activateTab(tab.dataset.pane)));
    ["#start", "#end", "#analysisBase", "#group", "#technician"].map($).forEach(control => control.addEventListener("change", render));
    $("#reset").addEventListener("click", () => {
      $("#start").value = reportData.bounds.default_start;
      $("#end").value = reportData.bounds.default_end;
      $("#analysisBase").value = "Entradas no período";
      $("#group").value = "Todos";
      $("#technician").value = "Todos";
      followLatest = true;
      render();
    });
    const themeButton = $("#theme");
    const setTheme = theme => {
      document.documentElement.dataset.theme = theme;
      themeButton.textContent = theme === "dark" ? "☀ Modo claro" : "☾ Modo escuro";
      localStorage.setItem("glpi-theme", theme);
    };
    setTheme(localStorage.getItem("glpi-theme") || "light");
    themeButton.addEventListener("click", () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"));
    pollManifest(true);
  }

  initializeUi();
})();

