/* Presenze Bus — app per il capobus.
 *
 * Privacy: la pagina non contiene dati. I dati del bus arrivano nel frammento del link
 * (#d=...), che il browser NON invia mai al server. Vengono salvati solo nel localStorage
 * di questo telefono. Il resoconto esce solo quando il capobus preme "Invia resoconto".
 *
 * Formato del pacchetto (JSON compresso deflate-raw + base64url), generato da gestione_bus/app_telefono.py:
 *   v2: { v:2, g:"gita", b:numero, au:"autista", ta:"tel", cb:"capobus", tc:"tel", f:[fermate bus],
 *         ps: posti per i passeggeri (facoltativo, dal 12/2026), tg: targa del bus (facoltativo, dal 12/2026),
 *         fp:[fermate persone], p:[[nome, cognome, telefono, indice in fp (-1 = nessuna), skipass(0/1)], ...] }
 *   v1 (vecchio): p:[[nome, cognome, telefono, fermata, formula, skipass], ...]
 * Internamente si usa sempre la forma v1: [nome, cognome, telefono, fermata, nota, skipass].
 *
 * Modifiche del capobus (sostituzioni e aggiunte) salvate a parte in "mod:<bus>" e applicate sopra
 * la lista del link: se arriva un link nuovo dello stesso bus restano valide, e se l'organizzatore
 * ha già inserito la stessa persona non viene duplicata.
 */
"use strict";

const PREFISSO = "presenze:";
const $ = (sel) => document.querySelector(sel);

// ---------------------------------------------------------------- archivio locale
const archivio = {
  leggi(k, predefinito) {
    try { const v = localStorage.getItem(PREFISSO + k); return v ? JSON.parse(v) : predefinito; }
    catch { return predefinito; }
  },
  scrivi(k, v) {
    try { localStorage.setItem(PREFISSO + k, JSON.stringify(v)); return true; }
    catch { avviso("Impossibile salvare sul telefono (memoria piena o navigazione privata)."); return false; }
  },
  rimuovi(k) { try { localStorage.removeItem(PREFISSO + k); } catch { /* niente */ } },
};

const chiaveBus = (pk) => `${pk.g}|${pk.b}`;
const chiavePersona = (p) => `${p[0]}|${p[1]}|${p[2]}`;

function elencoBus() { return archivio.leggi("elenco", []); }

function salvaBus(pk) {
  const k = chiaveBus(pk);
  archivio.scrivi("bus:" + k, pk);
  const elenco = elencoBus().filter((x) => x !== k);
  elenco.unshift(k);
  archivio.scrivi("elenco", elenco);
  archivio.scrivi("ultimo", k);
  return k;
}

function eliminaBus(k) {
  archivio.rimuovi("bus:" + k);
  archivio.rimuovi("stato:" + k);
  archivio.rimuovi("mod:" + k);
  archivio.scrivi("elenco", elencoBus().filter((x) => x !== k));
  archivio.rimuovi("ultimo");
}

// ---------------------------------------------------------------- decodifica link
async function decodifica(testo) {
  let s = testo.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const binario = atob(s);
  const byte = Uint8Array.from(binario, (c) => c.charCodeAt(0));
  const flusso = new Blob([byte]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const json = await new Response(flusso).text();
  const pk = JSON.parse(json);
  if (!Array.isArray(pk.p)) throw new Error("formato non riconosciuto");
  if (pk.v === 2) {
    const fp = pk.fp || [];
    pk.p = pk.p.map(([nome, cognome, tel, fi, sk]) =>
      [nome, cognome, tel, fi >= 0 ? fp[fi] || "" : "", sk ? "" : "Solo bus", sk ? 1 : 0]);
    delete pk.fp;
    pk.v = 1;
  }
  if (pk.v !== 1) throw new Error("versione non supportata: aggiorna l'app");
  return pk;
}

async function caricaDaLink() {
  const m = location.hash.match(/[#&]d=([A-Za-z0-9_-]+)/);
  if (!m) return null;
  // Il link contiene dati personali: lo tolgo dalla barra e dalla cronologia.
  history.replaceState(null, "", location.pathname + location.search);
  try {
    const pk = await decodifica(m[1]);
    const k = salvaBus(pk);
    avviso(`Caricato ${nomeBus(pk)}: ${pk.p.length} persone`);
    return k;
  } catch (e) {
    avviso("Link non valido o incompleto. Chiedi all'organizzatore di rimandarlo.");
    return null;
  }
}

// ---------------------------------------------------------------- stato interfaccia
let corrente = null;   // { k, pk, stato, mod }
let modo = "andata";

const nomeBus = (pk) => `Bus ${pk.b}`;
const haSkipass = (p) => p[5] === 1;
const normalizza = (s) => (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const chiaveNome = (nome, cognome) => normalizza(`${nome} ${cognome}`).replace(/[^a-z0-9]+/g, " ").trim();
// Spunte: chiave nome|cognome|telefono. Se non c'è (es. persona inserita a mano dal capobus con il telefono
// scritto diversamente, poi arrivata con il link dell'organizzatore) vale quella con lo stesso nome e cognome.
function statoDi(p) {
  const esatta = corrente.stato[chiavePersona(p)];
  if (esatta) return esatta;
  const prefisso = `${p[0]}|${p[1]}|`;
  const k = Object.keys(corrente.stato).find((x) => x.startsWith(prefisso));
  return k ? corrente.stato[k] : {};
}
const presente = (p) => !!statoDi(p).a;
// Lo skipass si consegna solo a chi l'ha pagato ED è salito sul bus.
const motivoSenzaSkipass = (p) => (!haSkipass(p) ? "Solo bus" : !presente(p) ? "Assente" : "");

/* Lista del bus = persone del link + modifiche del capobus.
 * Ogni riga: { p, n (N° nel bus), mano: null | { tipo: "sost"|"agg", id, vecchio } } */
function listaEffettiva(pk, mod) {
  const nelLink = new Set(pk.p.map((p) => chiaveNome(p[0], p[1])));
  const righe = pk.p.map((p, i) => ({ p, n: i + 1, mano: null }));
  const inFondo = [];
  for (const [id, s] of Object.entries(mod.sost || {})) {
    if (nelLink.has(chiaveNome(s.p[0], s.p[1]))) continue;      // già inserito dall'organizzatore
    const r = righe.find((x) => !x.mano && chiaveNome(x.p[0], x.p[1]) === id);
    const mano = { tipo: "sost", id, vecchio: s.vecchio };
    if (r) { r.p = s.p; r.mano = mano; }
    else inFondo.push({ p: s.p, mano });                        // chi usciva non è più nel link
  }
  for (const a of mod.agg || []) {
    if (!nelLink.has(chiaveNome(a.p[0], a.p[1]))) inFondo.push({ p: a.p, mano: { tipo: "agg", id: a.id } });
  }
  inFondo.forEach((r, i) => { r.n = pk.p.length + i + 1; righe.push(r); });
  return righe;
}

const righeCorrenti = () => listaEffettiva(corrente.pk, corrente.mod);
const salvaMod = () => archivio.scrivi("mod:" + corrente.k, corrente.mod);

function apriBus(k) {
  const pk = archivio.leggi("bus:" + k, null);
  if (!pk) return mostraVuoto();
  corrente = { k, pk, stato: archivio.leggi("stato:" + k, {}), mod: archivio.leggi("mod:" + k, {}) };
  archivio.scrivi("ultimo", k);
  $("#vuoto").hidden = true;
  $("#bus").hidden = false;
  disegnaTestata();
  disegnaLista();
}

function mostraVuoto() {
  corrente = null;
  $("#bus").hidden = true;
  $("#vuoto").hidden = false;
  const contenitore = $("#elenco-bus");
  contenitore.replaceChildren();
  for (const k of elencoBus()) {
    const pk = archivio.leggi("bus:" + k, null);
    if (!pk) continue;
    const b = document.createElement("button");
    b.innerHTML = `<strong></strong><br><span class="piccolo"></span>`;
    b.querySelector("strong").textContent = nomeBus(pk);
    const n = listaEffettiva(pk, archivio.leggi("mod:" + k, {})).length;
    b.querySelector("span").textContent = `${pk.g} · ${n} persone`;
    b.onclick = () => apriBus(k);
    contenitore.append(b);
  }
}

function contatto(etichetta, nome, tel) {
  if (!nome && !tel) return null;
  const span = document.createElement("span");
  span.textContent = `${etichetta}: ${nome || ""} `;
  if (tel) {
    const a = document.createElement("a");
    a.href = "tel:" + String(tel).replace(/[^\d+]/g, "");
    a.textContent = tel;
    span.append(a);
  }
  return span;
}

function disegnaTestata() {
  const { pk } = corrente;
  $("#titolo").textContent = nomeBus(pk);
  $("#sottotitolo").textContent = [pk.g, (pk.f || []).join(", ")].filter(Boolean).join(" · ");
  $("#contatti").replaceChildren(...[
    contatto("Capobus", pk.cb, pk.tc),
    contatto("Autista", pk.au, pk.ta),
    contatto("Targa", pk.tg),
  ].filter(Boolean));
  aggiornaConteggi();
}

function aggiornaConteggi() {
  const { pk } = corrente;
  const persone = righeCorrenti().map((r) => r.p);
  const presenti = persone.filter(presente);
  const dovuti = presenti.filter(haSkipass);
  const consegnati = dovuti.filter((p) => statoDi(p).s).length;
  $("#conta-andata").textContent = `${presenti.length} / ${persone.length}`;
  $("#conta-skipass").textContent = `${consegnati} / ${dovuti.length}`;
  const posti = pk.ps ? `${persone.length}/${pk.ps} posti` : "";
  $("#sottotitolo").textContent = [pk.g, (pk.f || []).join(", "), posti].filter(Boolean).join(" · ");

  // Quanti skipass deve ritirare il bus: presenti con formula che include lo skipass.
  const info = $("#info-skipass");
  const previsti = persone.filter(haSkipass).length;
  const soloBus = presenti.length - dovuti.length;
  const assenti = persone.length - presenti.length;
  if (!presenti.length) {
    info.innerHTML = `Skipass previsti: <strong>${previsti}</strong> · segna i presenti per il numero definitivo`;
  } else {
    const dettagli = [`${presenti.length} presenti`];
    if (soloBus) dettagli.push(`${soloBus} solo bus`);
    if (assenti) dettagli.push(`${assenti} assenti`);
    info.innerHTML = `🎿 Skipass da ritirare: <strong>${dovuti.length}</strong> · ${dettagli.join(" · ")}`;
  }
}

function disegnaLista() {
  const lista = $("#lista");
  const cerca = normalizza($("#cerca").value.trim());
  const soloMancanti = $("#solo-mancanti").checked;
  const campo = modo === "andata" ? "a" : "s";

  let righe = righeCorrenti();
  if (modo === "skipass") {
    righe.sort((x, y) => normalizza(x.p[1] + " " + x.p[0]).localeCompare(normalizza(y.p[1] + " " + y.p[0])));
  } else {
    // raggruppate per fermata (nell'ordine in cui compaiono), così anche chi è aggiunto a mano finisce al suo posto
    const ordine = [...new Set(righe.map((r) => r.p[3]))];
    righe = righe.map((r, i) => ({ r, i }))
      .sort((x, y) => ordine.indexOf(x.r.p[3]) - ordine.indexOf(y.r.p[3]) || x.i - y.i)
      .map((x) => x.r);
  }
  righe = righe.filter(({ p }) => {
    if (cerca && !normalizza(`${p[0]} ${p[1]} ${p[1]} ${p[0]}`).includes(cerca)) return false;
    if (soloMancanti) {
      if (modo === "skipass" && motivoSenzaSkipass(p)) return false;
      if (statoDi(p)[campo]) return false;
    }
    return true;
  });

  const nodi = [];
  let fermataPrecedente = null;
  for (const riga of righe) {
    const { p } = riga;
    if (modo === "andata" && p[3] !== fermataPrecedente) {
      fermataPrecedente = p[3];
      const li = document.createElement("li");
      li.className = "gruppo-fermata";
      li.textContent = p[3] || "Senza fermata";
      nodi.push(li);
    }
    nodi.push(rigaPersona(riga, campo));
  }
  if (!nodi.length) {
    const li = document.createElement("li");
    li.className = "niente";
    li.textContent = soloMancanti ? "Nessuno mancante 🎉" : "Nessun risultato";
    nodi.push(li);
  }
  lista.replaceChildren(...nodi);
}

function rigaPersona(riga, campo) {
  const { pk, stato } = corrente;
  const { p, n, mano } = riga;
  const k = chiavePersona(p);
  const motivo = campo === "s" ? motivoSenzaSkipass(p) : "";
  const nonDovuto = !!motivo;
  const fatto = !nonDovuto && !!statoDi(p)[campo];

  const li = document.createElement("li");
  li.className = "persona" + (fatto ? " fatto" : "") + (nonDovuto ? " nondovuto" : "");

  const num = document.createElement("span");
  num.className = "num";
  num.textContent = n;

  const dati = document.createElement("div");
  dati.className = "dati";
  const nome = document.createElement("div");
  nome.className = "nome";
  nome.textContent = `${p[1]} ${p[0]}`;
  if (n === 1 && pk.cb && normalizza(pk.cb).includes(normalizza(p[0])) && normalizza(pk.cb).includes(normalizza(p[1]))) {
    const capo = document.createElement("span");
    capo.className = "capo";
    capo.textContent = "CAPOBUS";
    nome.append(capo);
  }
  const info = document.createElement("div");
  info.className = "info";
  for (const t of [modo === "skipass" ? p[3] : "", p[4]].filter(Boolean)) {
    const s = document.createElement("span");
    s.textContent = t;
    info.append(s);
  }
  if (mano) {
    const s = document.createElement("span");
    s.className = "amano";
    s.textContent = mano.tipo === "sost" ? "inserito a mano" : "aggiunto a mano";
    info.append(s);
  }
  dati.append(nome, info);
  dati.onclick = () => apriScheda(riga);

  const nodi = [num, dati];
  if (p[2]) {
    const tel = document.createElement("a");
    tel.className = "tel";
    tel.href = "tel:" + String(p[2]).replace(/[^\d+]/g, "");
    tel.textContent = "📞";
    tel.setAttribute("aria-label", `Chiama ${p[0]} ${p[1]}`);
    nodi.push(tel);
  }

  const btn = document.createElement("button");
  btn.className = "spunta";
  if (nonDovuto) {
    btn.disabled = true;
    btn.textContent = motivo;
  } else {
    btn.textContent = fatto ? "✓" : "";
    btn.setAttribute("aria-label", `${campo === "a" ? "Presente" : "Skipass"} ${p[0]} ${p[1]}`);
    btn.setAttribute("aria-pressed", String(fatto));
    btn.onclick = () => {
      const voce = { ...statoDi(p) };
      voce[campo] = voce[campo] ? 0 : 1;
      stato[k] = voce;
      archivio.scrivi("stato:" + corrente.k, stato);
      if (navigator.vibrate) navigator.vibrate(15);
      aggiornaConteggi();
      if ($("#solo-mancanti").checked && voce[campo]) {
        setTimeout(disegnaLista, 250);   // lascia vedere la spunta prima di nascondere la riga
        li.classList.add("fatto"); btn.textContent = "✓";
      } else {
        li.replaceWith(rigaPersona(riga, campo));
      }
    };
  }
  nodi.push(btn);
  li.append(...nodi);
  return li;
}

// ---------------------------------------------------------------- resoconto
function csvCampo(v) {
  const s = v == null ? "" : String(v);
  return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function creaResoconto() {
  const { pk } = corrente;
  const ora = new Date();
  const righe = [
    ["# Resoconto presenze", "Gita", pk.g, "Bus", pk.b, "Inviato", ora.toISOString()],
    ["N", "Nome", "Cognome", "Fermata", "Presente andata", "Skipass consegnato", "Modifica", "Telefono"],
    ...righeCorrenti().map(({ p, n, mano }) => {
      const st = statoDi(p);
      const modifica = !mano ? "" : mano.tipo === "sost" ? `sostituisce: ${mano.vecchio}` : "aggiunto";
      return [n, p[0], p[1], p[3], st.a ? "SI" : "", haSkipass(p) ? (st.a && st.s ? "SI" : "") : "-",
        modifica, mano ? p[2] : ""];
    }),
  ];
  const testo = "﻿" + righe.map((r) => r.map(csvCampo).join(";")).join("\r\n") + "\r\n";
  const nomeFile = `Resoconto ${nomeBus(pk)} - ${pk.g}.csv`.replace(/[\\/:*?"<>|]/g, "-");
  return new File([testo], nomeFile, { type: "text/csv" });
}

async function inviaResoconto() {
  const file = creaResoconto();
  const { pk } = corrente;
  const titolo = `Resoconto ${nomeBus(pk)} - ${pk.g}`;
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: titolo, text: titolo });
      return;
    }
  } catch (e) {
    if (e && e.name === "AbortError") return;   // condivisione annullata dall'utente
  }
  // Ripiego: scarica il file, poi lo si invia a mano.
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  avviso("File scaricato: invialo all'organizzatore (es. WhatsApp → Documento).");
}

// ---------------------------------------------------------------- sostituzioni e aggiunte
function fermateDelBus() {
  const viste = new Map();
  for (const f of [...righeCorrenti().map((r) => r.p[3]), ...(corrente.pk.f || [])]) {
    if (f && !viste.has(normalizza(f))) viste.set(normalizza(f), f);
  }
  return [...viste.values()];
}

let schedaAperta = null;
function apriScheda(riga) {
  schedaAperta = riga;
  const { p, mano } = riga;
  $("#scheda-nome").textContent = `${p[1]} ${p[0]}`;
  $("#scheda-info").textContent = [p[3] || "senza fermata", p[2], p[4],
    mano ? (mano.tipo === "sost" ? `inserito a mano al posto di ${mano.vecchio}` : "aggiunto a mano") : ""]
    .filter(Boolean).join(" · ");
  $("#scheda-sostituisci").hidden = !!mano;
  $("#scheda-modifica").hidden = !mano;
  $("#scheda-annulla").hidden = !mano;
  $("#scheda-annulla").textContent = mano?.tipo === "sost"
    ? `Annulla la sostituzione (torna ${mano.vecchio})` : "Togli questa persona";
  $("#scheda").returnValue = "";
  $("#scheda").showModal();
}

function sceltaScheda() {
  const riga = schedaAperta;
  const scelta = $("#scheda").returnValue;
  if (!riga || !corrente) return;
  const { p, mano } = riga;
  if (scelta === "sostituisci") {
    apriModulo(`Sostituisci ${p[0]} ${p[1]}`,
      "Scrivi i dati di chi sale al suo posto: il nome vecchio sparisce dalla lista.",
      { fermata: p[3] }, (nuovo) => {
        corrente.mod.sost = corrente.mod.sost || {};
        corrente.mod.sost[chiaveNome(p[0], p[1])] = { vecchio: `${p[0]} ${p[1]}`, p: nuovo };
        return `${p[0]} ${p[1]} sostituito da ${nuovo[0]} ${nuovo[1]}`;
      }, riga);
  } else if (scelta === "modifica") {
    apriModulo("Correggi i dati", "", { nome: p[0], cognome: p[1], tel: p[2], fermata: p[3], solobus: !haSkipass(p) },
      (nuovo) => {
        if (mano.tipo === "sost") corrente.mod.sost[mano.id].p = nuovo;
        else corrente.mod.agg.find((a) => a.id === mano.id).p = nuovo;
        const vecchia = statoDi(p);                         // le spunte seguono la persona
        delete corrente.stato[chiavePersona(p)];
        corrente.stato[chiavePersona(nuovo)] = vecchia;
        archivio.scrivi("stato:" + corrente.k, corrente.stato);
        return "Dati corretti";
      }, riga);
  } else if (scelta === "annulla") {
    const testo = mano.tipo === "sost" ? `Annullare la sostituzione? Torna in lista ${mano.vecchio}.`
      : `Togliere ${p[0]} ${p[1]} dalla lista?`;
    if (!confirm(testo)) return;
    if (mano.tipo === "sost") delete corrente.mod.sost[mano.id];
    else corrente.mod.agg = corrente.mod.agg.filter((a) => a.id !== mano.id);
    salvaMod();
    ridisegna();
  }
}

function aggiungiPersona() {
  const n = righeCorrenti().length;
  if (corrente.pk.ps && n >= corrente.pk.ps) {
    alert(`Il bus è pieno (${n}/${corrente.pk.ps} posti).\n\n` +
      "Se qualcuno sale al posto di un altro, tocca il nome di chi non viene e scegli «Sostituisci».");
    return;
  }
  apriModulo("Aggiungi persona", corrente.pk.ps ? `Posti liberi: ${corrente.pk.ps - n}` : "", {}, (nuovo) => {
    corrente.mod.agg = corrente.mod.agg || [];
    corrente.mod.agg.push({ id: `a${Date.now()}`, p: nuovo });
    return `${nuovo[0]} ${nuovo[1]} aggiunto`;
  });
}

let moduloAperto = null;   // { salva, riga }
function apriModulo(titolo, sottotitolo, valori, salva, riga = null) {
  const form = $("#modulo-form");
  form.reset();
  $("#modulo-titolo").textContent = titolo;
  $("#modulo-sottotitolo").textContent = sottotitolo;
  $("#modulo-sottotitolo").hidden = !sottotitolo;
  const select = form.elements.fermata;
  const fermate = fermateDelBus();
  select.replaceChildren(...[...fermate, ""].map((f) => {
    const o = document.createElement("option");
    o.value = f;
    o.textContent = f || "Senza fermata";
    return o;
  }));
  form.elements.nome.value = valori.nome || "";
  form.elements.cognome.value = valori.cognome || "";
  form.elements.tel.value = valori.tel || "";
  select.value = valori.fermata && fermate.includes(valori.fermata) ? valori.fermata : (fermate[0] || "");
  form.elements.solobus.checked = !!valori.solobus;
  moduloAperto = { salva, riga };
  $("#modulo").returnValue = "";
  $("#modulo").showModal();
}

function chiudiModulo() {
  if ($("#modulo").returnValue !== "salva" || !moduloAperto || !corrente) return;
  const f = $("#modulo-form").elements;
  // "  mario  ROSSI " -> "Mario Rossi" (come nell'organizzatore)
  const pulisci = (s) => s.trim().replace(/\s+/g, " ").toLowerCase()
    .replace(/(^|[\s'-])(\p{L})/gu, (_, prima, lettera) => prima + lettera.toUpperCase());
  const nome = pulisci(f.nome.value), cognome = pulisci(f.cognome.value);
  if (!nome || !cognome) return;
  const solobus = f.solobus.checked;
  const nuovo = [nome, cognome, f.tel.value.replace(/[^\d+ ]/g, "").trim(), f.fermata.value,
    solobus ? "Solo bus" : "", solobus ? 0 : 1];
  const doppio = righeCorrenti().some((r) => r !== moduloAperto.riga && chiaveNome(r.p[0], r.p[1]) === chiaveNome(nome, cognome));
  if (doppio) {
    alert(`${nome} ${cognome} è già nella lista di questo bus.`);
    $("#modulo").returnValue = "";
    $("#modulo").showModal();          // i dati scritti restano nel modulo
    return;
  }
  const messaggio = moduloAperto.salva(nuovo);
  salvaMod();
  ridisegna();
  avviso(messaggio);
}

function ridisegna() {
  aggiornaConteggi();
  disegnaLista();
}

// ---------------------------------------------------------------- varie
let timerAvviso;
function avviso(testo) {
  const el = $("#avviso");
  el.textContent = testo;
  el.hidden = false;
  clearTimeout(timerAvviso);
  timerAvviso = setTimeout(() => { el.hidden = true; }, 3500);
}

function impostaModo(nuovo) {
  modo = nuovo;
  document.querySelectorAll(".modo").forEach((b) => {
    const attivo = b.dataset.modo === modo;
    b.classList.toggle("attivo", attivo);
    b.setAttribute("aria-selected", String(attivo));
  });
  disegnaLista();
  window.scrollTo(0, 0);
}

function collega() {
  document.querySelectorAll(".modo").forEach((b) => { b.onclick = () => impostaModo(b.dataset.modo); });
  $("#cerca").addEventListener("input", disegnaLista);
  $("#solo-mancanti").addEventListener("change", disegnaLista);
  $("#btn-invia").onclick = inviaResoconto;
  $("#btn-menu").onclick = () => $("#menu").showModal();
  $("#menu").addEventListener("close", () => {
    const scelta = $("#menu").returnValue;
    if (!corrente) return;
    if (scelta === "bus") mostraVuoto();
    if (scelta === "aggiungi") aggiungiPersona();
    if (scelta === "azzera" && confirm(`Azzerare tutte le spunte di ${nomeBus(corrente.pk)}?`)) {
      corrente.stato = {};
      archivio.scrivi("stato:" + corrente.k, {});
      aggiornaConteggi();
      disegnaLista();
    }
    if (scelta === "elimina" && confirm(`Eliminare ${nomeBus(corrente.pk)} e le sue spunte da questo telefono?`)) {
      eliminaBus(corrente.k);
      mostraVuoto();
    }
  });
  $("#scheda").addEventListener("close", sceltaScheda);
  $("#modulo").addEventListener("close", chiudiModulo);
  window.addEventListener("hashchange", async () => {
    const k = await caricaDaLink();
    if (k) apriBus(k);
  });
}

async function avvio() {
  collega();
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  const k = (await caricaDaLink()) || archivio.leggi("ultimo", null);
  if (k && archivio.leggi("bus:" + k, null)) apriBus(k);
  else mostraVuoto();
}

avvio();
