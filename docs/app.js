/* ===========================================================================
   Trampolin-Wertungssuche

   Reines JavaScript, kein Framework, keine Bauwerkzeuge. Die Datei ist von
   oben nach unten lesbar: erst Hilfsfunktionen, dann Laden, dann Suchen,
   dann Anzeigen, am Ende das Zusammenschalten.

   So funktioniert die Suche:

     1. Beim Start wird personen.json geladen - ein kleiner Index mit einem
        Eintrag pro Person (Name, Jahrgang, Verein, Anzahl der Wertungen) und
        dem Verweis auf die Datei mit den Einzelwertungen.
     2. Die Eingabe wird im Index gesucht. Das geht im Browser und ohne
        Server, weil der Index klein ist.
     3. Erst wenn Treffer da sind, werden die Dateien mit den Einzelwertungen
        geladen - und nur die, in denen die Treffer stehen. Einmal geladen,
        bleiben sie im Speicher.

   Warum ein Index und nicht nur a.json ... z.json: die Wertungen sind nach
   dem ersten Buchstaben des Nachnamens aufgeteilt. Die Suche nach "Jonas"
   verrät aber nicht, in welcher Datei die Person steht. Ohne Index müsste die
   Seite alle 25 Dateien laden, also rund 9 MB.
   =========================================================================== */

'use strict';

/* --------------------------------------------------------------- Konstanten */

const ORDNER = 'data/';
const MIN_ZEICHEN = 2;
/**
 * So viele Personen werden in der Trefferliste gezeigt. Die Liste ist
 * zugeklappt und kostet fast nichts, deshalb darf sie lang sein.
 */
const MAX_PERSONEN = 60;
/** Zeilen pro Person, bevor "alle anzeigen" kommt. */
const MAX_ZEILEN_ANFANGS = 25;

/* ----------------------------------------------------------- Zahlenformate */

/** Erzeugt einen Formatierer mit festen Nachkommastellen. */
function formatierer(min, max) {
  return new Intl.NumberFormat('de-DE', {
    minimumFractionDigits: min,
    maximumFractionDigits: max
  });
}

const F_EINE   = formatierer(1, 1);
const F_ZWEI   = formatierer(2, 2);
const F_DREI   = formatierer(1, 3);
const F_T      = formatierer(2, 3);
const F_GANZ   = formatierer(0, 0);

/** Zahl anzeigen, oder einen Gedankenstrich wenn es den Wert nicht gibt. */
function zahl(wert, format) {
  if (wert === null || wert === undefined) return '–';
  return format.format(wert);
}

/** 2025-10-05 wird zu 05.10.2025. */
function datumAnzeigen(iso) {
  if (!iso || iso.length < 10) return '–';
  return iso.slice(8, 10) + '.' + iso.slice(5, 7) + '.' + iso.slice(0, 4);
}

/** Zeitstempel aus meta.json lesbar machen. */
function zeitpunktAnzeigen(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })
       + ', ' + d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
       + ' Uhr';
}

/* ------------------------------------------------------- Namen vergleichbar */

/**
 * Bringt einen Namen auf die Vergleichsform.
 *
 * WICHTIG: Diese Regeln müssen dieselben sein wie in
 * crawler/src/main/java/de/wertungssuche/Namen.java - sonst sucht die Seite
 * in der falschen Datei. Schritt für Schritt:
 *   1. kleinschreiben
 *   2. ä -> a, ö -> o, ü -> u, ß -> ss
 *   3. alle übrigen Akzente entfernen (é -> e, č -> c, å -> a)
 *   4. mehrere Leerzeichen zu einem
 */
function normalisieren(text) {
  if (!text) return '';
  return text
    .toLowerCase()
    .replace(/ä/g, 'a')
    .replace(/ö/g, 'o')
    .replace(/ü/g, 'u')
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Die ausgeschriebene Form eines Namens: ä -> ae, ö -> oe, ü -> ue, ß -> ss.
 *
 * Damit findet die Eingabe "mueller" auch "Müller". Wichtig ist die Richtung:
 * wir schreiben den **gespeicherten** Namen aus, statt die Eingabe
 * zusammenzuziehen. Andersherum würde aus "Neuer" ein "Ner" und aus "Bauer"
 * ein "Bar" - dann fände "bar" plötzlich "Bauer".
 *
 * Diese Form dient nur der Suche. Für die Zuordnung von Wertungen zu Personen
 * gilt weiter normalisieren(), damit "Mueller" und "Müller" nicht
 * stillschweigend zu einer Person verschmelzen.
 */
function ausgeschrieben(text) {
  if (!text) return '';
  return text
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Alle Formen eines Namens, gegen die gesucht wird: der ganze Name und seine
 * einzelnen Wörter, jeweils in der Vergleichsform und in der ausgeschriebenen
 * Form. Doppel- und Bindestrichnamen werden dabei zerlegt, damit
 * "Anna-Lena Schmitz-Berg" auch mit "berg anna" gefunden wird.
 */
function suchformen(vorname, nachname) {
  const formen = new Set();
  for (const roh of [vorname, nachname]) {
    if (!roh) continue;
    for (const variante of [normalisieren(roh), ausgeschrieben(roh)]) {
      if (!variante) continue;
      formen.add(variante);
      for (const stueck of variante.split(/[\s-]+/)) {
        if (stueck) formen.add(stueck);
      }
    }
  }
  return [...formen];
}

/* ------------------------------------------------------------- Daten laden */

/** Alles, was die Seite im Speicher hält. */
const speicher = {
  meta: null,
  personen: [],          // der Suchindex
  wertungen: new Map(),  // Dateiname -> Liste der Wertungen
  ladend: new Map()      // Dateiname -> laufendes Versprechen, gegen Doppelladen
};

async function jsonHolen(datei) {
  const antwort = await fetch(ORDNER + datei, { cache: 'no-cache' });
  if (!antwort.ok) {
    throw new Error(datei + ': HTTP ' + antwort.status);
  }
  return antwort.json();
}

/**
 * Lädt eine Wertungsdatei, falls noch nicht geladen.
 * Mehrfache Aufrufe für dieselbe Datei teilen sich eine Anfrage.
 */
function wertungenHolen(name) {
  if (speicher.wertungen.has(name)) {
    return Promise.resolve(speicher.wertungen.get(name));
  }
  if (speicher.ladend.has(name)) {
    return speicher.ladend.get(name);
  }
  const versprechen = jsonHolen(name + '.json')
    .then(liste => {
      speicher.wertungen.set(name, liste);
      speicher.ladend.delete(name);
      return liste;
    })
    .catch(fehler => {
      speicher.ladend.delete(name);
      throw fehler;
    });
  speicher.ladend.set(name, versprechen);
  return versprechen;
}

/* ------------------------------------------------------------------ Suchen */

/**
 * Sucht Personen zur Eingabe.
 *
 * Die Eingabe wird in Wörter zerlegt. Ein Treffer liegt vor, wenn **jedes**
 * eingegebene Wort der Anfang irgendeiner Suchform des Namens ist - siehe
 * suchformen(). Damit findet "muller lena" dasselbe wie "lena mu" und wie
 * "mueller", und Doppelnamen wie "Anna-Lena Schmitz-Berg" werden auch mit
 * "berg anna" gefunden.
 */
function personenSuchen(eingabe) {
  // Die Eingabe nur zusammenziehen, nie ausschreiben: die ausgeschriebene
  // Form steckt schon in den Suchformen der gespeicherten Namen.
  const woerter = normalisieren(eingabe).split(' ').filter(w => w.length > 0);
  if (woerter.length === 0) return [];

  const treffer = [];

  for (const person of speicher.personen) {
    // Alle Namensteile, gegen die geprüft wird.
    const teile = person._teile;
    let alleGefunden = true;

    for (const wort of woerter) {
      let gefunden = false;
      for (const teil of teile) {
        if (teil.startsWith(wort)) { gefunden = true; break; }
      }
      if (!gefunden) { alleGefunden = false; break; }
    }
    if (alleGefunden) treffer.push(person);
  }

  // Wer mehr Wertungen hat, steht oben - meist ist das die gesuchte Person.
  treffer.sort((a, b) => {
    if (b.anzahl !== a.anzahl) return b.anzahl - a.anzahl;
    return a._sortName.localeCompare(b._sortName, 'de');
  });
  return treffer;
}

/**
 * Holt alle Wertungen einer Person aus einer geladenen Datei.
 *
 * Zusammengehalten wird über Nachname, Vorname und Jahrgang – ohne Verein.
 * Warum: die Vereinsangabe ist bei sporttech.io nicht stabil, jeder
 * Veranstalter trägt sie neu ein ("TV Voerde" und "TV Voerde 1920 e.V." sind
 * derselbe Verein). Dazu kommen echte Vereinswechsel. Nimmt man den Verein in
 * die Identität auf, zerfällt die Laufbahn einer Turnerin in mehrere Karten.
 * Dieselbe Regel steckt in Wertung.personSchluessel() im Crawler.
 */
function wertungenDerPerson(person) {
  const liste = speicher.wertungen.get(person.datei) || [];
  return liste
    .filter(w =>
      normalisieren(w.nachname) === normalisieren(person.nachname) &&
      normalisieren(w.vorname) === normalisieren(person.vorname) &&
      (w.jahrgang || null) === (person.jahrgang || null))
    // Neueste zuerst; innerhalb eines Tages nach Wettkampf und Durchgang.
    .sort((a, b) => {
      const d = (b.datum || '').localeCompare(a.datum || '');
      if (d !== 0) return d;
      const e = (a.wettkampf || '').localeCompare(b.wettkampf || '', 'de');
      if (e !== 0) return e;
      return (a.durchgang || '').localeCompare(b.durchgang || '', 'de');
    });
}

/* ----------------------------------------------------------- Bausteine HTML */

/** Erzeugt ein Element mit Klasse und Textinhalt. */
function el(tag, klasse, text) {
  const knoten = document.createElement(tag);
  if (klasse) knoten.className = klasse;
  if (text !== undefined && text !== null) knoten.textContent = text;
  return knoten;
}

/** Eine Kennzahl-Kachel über der Tabelle. */
function kachelBauen(titel, wert, zusatz, farbe) {
  const kachel = el('div', 'kachel');

  const oben = el('div', 'kachel-oben' + (farbe ? ' mit-farbe' : ''), titel);
  if (farbe) oben.style.setProperty('--farbe', farbe);
  kachel.appendChild(oben);

  const wertKnoten = el('div', 'kachel-wert', wert);
  if (zusatz) {
    wertKnoten.appendChild(el('span', 'kachel-zusatz', ' ' + zusatz));
  }
  kachel.appendChild(wertKnoten);
  return kachel;
}

/** Eine Tabellenzelle. data-spalte wird in der Mobilansicht als Label gezeigt. */
function zelle(klasse, spalte, inhalt) {
  const td = el('td', klasse);
  td.setAttribute('data-spalte', spalte);
  if (inhalt instanceof Node) {
    td.appendChild(inhalt);
  } else {
    td.textContent = inhalt;
  }
  return td;
}

/**
 * Die Tabelle mit allen Wertungen einer Person.
 *
 * Die Zeilen sind nach Datum absteigend sortiert. Damit man sich darin
 * zurechtfindet, bekommt die Tabelle zwei Gliederungsebenen:
 *
 *   - ein Jahresband, sobald ein neues Jahr beginnt
 *   - eine kräftige Trennlinie, sobald ein neuer Wettkampf beginnt
 *     (Wettkampf heißt hier: dasselbe Event und dieselbe Wettkampfklasse)
 *
 * Innerhalb eines Wettkampfs werden Datum, Event und Wettkampfklasse nur in
 * der ersten Zeile hervorgehoben; die Folgezeilen zeigen sie blass. Der Text
 * bleibt im Dokument, damit Vorlesewerkzeuge und das Kopieren vollständige
 * Zeilen bekommen - und damit in der Handyansicht, wo jede Zeile eine eigene
 * Karte ist, nichts fehlt.
 */
const SPALTEN_ANZAHL = 12;

function tabelleBauen(zeilen) {
  const rahmen = el('div', 'tabelle-rahmen');
  const tabelle = el('table');

  const kopf = el('thead');
  const kopfZeile = el('tr');
  // "trenner" setzt eine senkrechte Linie links von der Spalte. Sie gliedert
  // die Tabelle in Blöcke: wann und wo · was · Platz · Teilnoten · Gesamt ·
  // Quelle.
  const spalten = [
    ['Datum', ''], ['Event', 'trenner'], ['Wettkampf', ''], ['Durchgang', ''],
    ['Platz', 'rechts trenner'],
    ['D', 'rechts trenner'], ['E', 'rechts'], ['T', 'rechts'],
    ['H', 'rechts'], ['Penalty', 'rechts'],
    ['Gesamt', 'rechts trenner'],
    ['Quelle', 'trenner']
  ];
  for (const [name, klasse] of spalten) {
    kopfZeile.appendChild(el('th', klasse, name));
  }
  kopf.appendChild(kopfZeile);
  tabelle.appendChild(kopf);

  const koerper = el('tbody');

  let letztesJahr = null;
  let letzterWettkampf = null;

  for (const w of zeilen) {
    const jahr = (w.datum || '').slice(0, 4);
    // Ein Wettkampf ist dasselbe Event plus dieselbe Wettkampfklasse.
    const wettkampfSchluessel = (w.eventId || '') + '|' + (w.wettkampf || '');

    if (jahr && jahr !== letztesJahr) {
      koerper.appendChild(jahresBand(jahr));
      letztesJahr = jahr;
      letzterWettkampf = null; // nach einem Jahresband immer neu anfangen
    }

    const neuerWettkampf = wettkampfSchluessel !== letzterWettkampf;
    letzterWettkampf = wettkampfSchluessel;

    const tr = el('tr', neuerWettkampf ? 'wk-start' : 'wk-fortsetzung');

    tr.appendChild(zelle('datum-zelle', 'Datum', datumAnzeigen(w.datum)));
    tr.appendChild(zelle('event-zelle trenner', 'Event', w.event || '–'));
    tr.appendChild(zelle('wettkampf-zelle', 'Wettkampf', w.wettkampf || '–'));
    tr.appendChild(zelle('durchgang-zelle', 'Durchgang', durchgangInhalt(w)));

    const platzKlasse = 'platz-zelle trenner'
      + (w.platz && w.platz <= 3 ? ' platz-' + w.platz : '');
    tr.appendChild(zelle(platzKlasse, 'Platz',
      w.platz ? F_GANZ.format(w.platz) + '.' : '–'));

    tr.appendChild(wertZelle(zahlKlasse(w.d) + ' trenner', 'D', w, 'd', F_DREI));
    tr.appendChild(wertZelle(zahlKlasse(w.e), 'E', w, 'e', F_DREI));
    tr.appendChild(wertZelle(zahlKlasse(w.t), 'T', w, 't', F_T));
    tr.appendChild(wertZelle(zahlKlasse(w.h), 'H', w, 'h', F_ZWEI));
    tr.appendChild(zelle(zahlKlasse(w.abzug), 'Penalty', zahl(w.abzug, F_EINE)));
    tr.appendChild(wertZelle('gesamt-zelle trenner', 'Gesamt', w, 'gesamt', F_DREI));

    const td = el('td', 'link-zelle trenner');
    td.setAttribute('data-spalte', 'Quelle');
    if (w.link) {
      const a = el('a', null, 'sporttech.io');
      a.href = w.link;
      a.target = '_blank';
      a.rel = 'noopener';
      a.title = 'Ergebnisliste dieses Durchgangs auf sporttech.io';
      td.appendChild(a);
    } else {
      td.textContent = '–';
    }
    tr.appendChild(td);

    koerper.appendChild(tr);
  }

  tabelle.appendChild(koerper);
  rahmen.appendChild(tabelle);
  return rahmen;
}

/**
 * Der Inhalt der Spalte "Durchgang": der Name und, wenn der Durchgang aus
 * mehreren Übungen besteht, die Nummer der Übung.
 *
 * Ausgeschrieben als "Qualifikation · Übung 2" und nicht als
 * "Qualifikation 2": letzteres meint im Trampolinturnen den zweiten
 * Durchgang, also das Halbfinale. In den Daten bleiben Durchgang und Übung
 * zwei getrennte Felder, hier werden sie nur gemeinsam angezeigt.
 *
 * Bei einem Durchgang aus einer einzigen Übung bleibt die Nummer weg - ein
 * "Finale · Übung 1" sagt nichts.
 */
function durchgangInhalt(w) {
  // Ein einzelnes Element, kein Fragment: in der Kartenansicht ist die Zelle
  // ein Flex-Kasten mit space-between. Zwei lose Kinder würden sonst
  // auseinandergezogen - "Qualifikation" links, "· Übung 1" ganz rechts.
  const kasten = el('span', 'durchgang-inhalt');
  kasten.appendChild(document.createTextNode(w.durchgang || '–'));

  if (w.uebungen > 1 && w.uebung != null) {
    kasten.appendChild(el('span', 'uebung-zusatz',
      ' · Übung ' + F_GANZ.format(w.uebung)));
  }
  return kasten;
}

/** Eine Zeile über die volle Breite, die ein neues Jahr ankündigt. */
function jahresBand(jahr) {
  const tr = el('tr', 'jahr-band');
  const td = el('td');
  td.colSpan = SPALTEN_ANZAHL;
  td.appendChild(el('span', 'jahr-zahl', jahr));
  tr.appendChild(td);
  return tr;
}

/**
 * Eine Zelle mit einem Wert, der markiert werden kann (D, E, T, H, Gesamt).
 * Der Rohwert steht im data-Attribut, damit markierungenAnwenden() die
 * Markierung später ändern kann, ohne die Tabelle neu zu bauen.
 */
function wertZelle(klasse, spalte, w, feld, format) {
  const td = zelle(klasse, spalte, zahl(w[feld], format));
  const wert = w[feld];
  if (wert !== null && wert !== undefined) {
    td.dataset.feld = feld;
    td.dataset.wert = String(wert);
    td.dataset.bereich = bereichVon(w);
    zelleMarkieren(td);
  }
  return td;
}

function zahlKlasse(wert) {
  return (wert === null || wert === undefined) ? 'zahl leer' : 'zahl';
}

/**
 * Die Vereins- und Nationszeile einer Person.
 *
 * Mehrere Einträge entstehen durch Vereinswechsel und durch unterschiedliche
 * Schreibweisen desselben Vereins - beides gehört zu derselben Person. Es
 * werden höchstens zwei weitere ausgeschrieben; manche Personen haben fünf
 * Schreibweisen, und das wäre eine Textwüste. Die vollständige Liste steht
 * im Tooltip.
 */
function vereinsZeileBauen(person) {
  const zeile = el('p', 'person-verein');
  const nationen = person.nationen || [];
  const vereine = person.vereine || [];

  for (const n of nationen) {
    zeile.appendChild(el('span', 'person-nation', n));
  }
  if (vereine.length > 0) {
    if (nationen.length > 0) zeile.appendChild(document.createTextNode(' · '));
    zeile.appendChild(document.createTextNode(vereine[0]));

    if (vereine.length > 1) {
      const weitere = vereine.slice(1);
      const sichtbar = weitere.slice(0, 2);
      const rest = weitere.length - sichtbar.length;

      const frueher = el('span', 'person-frueher',
        ' · früher ' + sichtbar.join(' · ')
        + (rest > 0 ? ' und ' + rest + ' weitere' : ''));
      frueher.title = 'Alle Vereinsangaben dieser Person:\n'
        + vereine.join('\n')
        + '\n\nMehrere Einträge entstehen durch Vereinswechsel und durch '
        + 'unterschiedliche Schreibweisen desselben Vereins.';
      zeile.appendChild(frueher);
    }
  } else if (nationen.length === 0) {
    zeile.textContent = 'ohne Vereinsangabe';
  }
  return zeile;
}

/**
 * Eine Person in der Trefferliste - zugeklappt.
 *
 * Gebaut wird zunächst nur die Übersichtszeile, und zwar allein aus dem
 * Suchindex. Die Datei mit den Einzelwertungen wird erst geholt, wenn man
 * die Person wirklich aufklappt. Bei 30 Treffern spart das 30 Tabellen und
 * bis zu 1,4 MB, die niemand sehen wollte.
 *
 * Als Element dient <details>/<summary>: Auf- und Zuklappen, Tastatur und
 * Vorlesewerkzeuge funktionieren damit ohne eigenes JavaScript.
 */
function personBauen(person) {
  const block = el('details', 'person');

  // --- Übersichtszeile ---
  const kopf = el('summary', 'person-kopf');

  const links = el('div', 'person-links');
  const titel = el('div', 'person-titel');
  titel.appendChild(el('h3', 'person-name',
    [person.vorname, person.nachname].filter(Boolean).join(' ')));
  if (person.jahrgang) {
    titel.appendChild(el('span', 'person-jahrgang', String(person.jahrgang)));
  }
  links.appendChild(titel);
  links.appendChild(vereinsZeileBauen(person));
  kopf.appendChild(links);

  // Kennzahlen, die schon im Suchindex stehen - dafür muss nichts geladen
  // werden.
  const rechts = el('div', 'person-zahlen');
  rechts.appendChild(uebersichtsWert('Wettkämpfe', F_GANZ.format(person.wettkaempfe)));
  rechts.appendChild(uebersichtsWert('Übungen', F_GANZ.format(person.anzahl)));
  rechts.appendChild(uebersichtsWert('Bestwert',
    person.bestGesamt == null ? '–' : F_DREI.format(person.bestGesamt)));
  rechts.appendChild(uebersichtsWert('zuletzt',
    datumAnzeigen(person.letzterWettkampf)));
  kopf.appendChild(rechts);

  kopf.appendChild(el('span', 'person-pfeil'));
  block.appendChild(kopf);

  // --- Inhalt, erst beim Aufklappen ---
  let geladen = false;
  block.addEventListener('toggle', async () => {
    if (!block.open || geladen) return;
    geladen = true;

    const laedt = el('div', 'person-laedt');
    laedt.appendChild(el('span', 'punkte', 'Wertungen werden geladen'));
    block.appendChild(laedt);

    try {
      await wertungenHolen(person.datei);
      const zeilen = wertungenDerPerson(person);
      laedt.remove();

      if (zeilen.length === 0) {
        block.appendChild(personFehler(
          'Zu dieser Person stehen keine Wertungen in ' + person.datei
          + '.json. Meist liegt das an einer alten Zwischenspeicherung im '
          + 'Browser – ein Neuladen mit Strg+F5 behebt es.'));
        return;
      }
      inhaltAnhaengen(block, zeilen);

    } catch (fehler) {
      laedt.remove();
      geladen = false; // beim nächsten Aufklappen neu versuchen
      block.appendChild(personFehler(
        'Die Wertungen konnten nicht geladen werden: ' + fehler.message
        + '. Nochmal zu- und aufklappen versucht es erneut.'));
    }
  });

  return block;
}

/** Ein beschrifteter Wert in der Übersichtszeile. */
function uebersichtsWert(titel, wert) {
  const kasten = el('div', 'person-zahl');
  kasten.appendChild(el('span', 'person-zahl-titel', titel));
  kasten.appendChild(el('span', 'person-zahl-wert', wert));
  return kasten;
}

function personFehler(text) {
  return el('div', 'person-fehler', text);
}

/** Kennzahlen-Kacheln und Tabelle, sobald die Wertungen da sind. */
function inhaltAnhaengen(block, zeilen) {
  const beste = besteWerte(zeilen);

  const kacheln = el('div', 'kacheln');
  kacheln.appendChild(kachelBauen('Bestwert Gesamt',
    beste.gesamt === null ? '–' : F_DREI.format(beste.gesamt)));
  kacheln.appendChild(kachelBauen('Beste D',
    beste.d === null ? '–' : F_DREI.format(beste.d), null, 'var(--n-d)'));
  kacheln.appendChild(kachelBauen('Beste E',
    beste.e === null ? '–' : F_DREI.format(beste.e), null, 'var(--n-e)'));
  kacheln.appendChild(kachelBauen('Beste T',
    beste.t === null ? '–' : F_T.format(beste.t), null, 'var(--n-t)'));
  kacheln.appendChild(kachelBauen('Beste H',
    beste.h === null ? '–' : F_ZWEI.format(beste.h), null, 'var(--n-h)'));
  block.appendChild(kacheln);

  const gekuerzt = zeilen.length > MAX_ZEILEN_ANFANGS;
  const sichtbar = gekuerzt ? zeilen.slice(0, MAX_ZEILEN_ANFANGS) : zeilen;

  const tabelle = tabelleBauen(sichtbar);
  block.appendChild(tabelle);

  if (gekuerzt) {
    const knopf = el('button', 'mehr',
      'Alle ' + F_GANZ.format(zeilen.length) + ' Übungen anzeigen');
    knopf.type = 'button';
    knopf.addEventListener('click', () => {
      block.replaceChild(tabelleBauen(zeilen), tabelle);
      knopf.remove();
    });
    block.appendChild(knopf);
  }
}

/** Der jeweils beste Wert einer Person, je Teilnote und gesamt. */
function besteWerte(zeilen) {
  const beste = { gesamt: null, d: null, e: null, t: null, h: null };

  for (const w of zeilen) {
    for (const feld of ['gesamt', 'd', 'e', 't', 'h']) {
      const wert = w[feld];
      if (wert !== null && wert !== undefined
          && (beste[feld] === null || wert > beste[feld])) {
        beste[feld] = wert;
      }
    }
  }
  return beste;
}

/* ----------------------------------------------------------------- Anzeige */

const knoten = {
  feld: document.getElementById('suchfeld'),
  leeren: document.getElementById('leeren'),
  zustand: document.getElementById('zustand'),
  ergebnisse: document.getElementById('ergebnisse'),
  bestand: document.getElementById('bestand'),
  fussStand: document.getElementById('fussStand'),
  themaSchalter: document.getElementById('themaSchalter'),
  themaText: document.getElementById('themaText')
};

/** Schreibt eine Meldung in den Zustandsbereich. */
function zustandZeigen(html, istFehler) {
  knoten.zustand.className = 'zustand' + (istFehler ? ' fehler' : '');
  knoten.zustand.innerHTML = html;
}

function zustandLeeren() {
  knoten.zustand.className = 'zustand';
  knoten.zustand.innerHTML = '';
}

function ergebnisseLeeren() {
  knoten.ergebnisse.replaceChildren();
}

/* ------------------------------------------------------------- Suchvorgang */

/**
 * Baut die Trefferliste neu auf.
 *
 * Läuft ohne Warten auf das Netz: gesucht wird im Suchindex, der schon im
 * Speicher liegt, und die Trefferliste zeigt nur die Übersichtszeilen. Erst
 * das Aufklappen einer Person holt deren Wertungsdatei - siehe personBauen().
 */
function suchen() {
  const eingabe = knoten.feld.value;
  knoten.leeren.hidden = eingabe.length === 0;

  if (normalisieren(eingabe).replace(/\s/g, '').length < MIN_ZEICHEN) {
    ergebnisseLeeren();
    if (eingabe.length === 0) {
      zustandLeeren();
    } else {
      zustandZeigen('<p>Bitte mindestens ' + MIN_ZEICHEN
        + ' Buchstaben eingeben.</p>');
    }
    return;
  }

  const treffer = personenSuchen(eingabe);

  if (treffer.length === 0) {
    ergebnisseLeeren();
    zustandZeigen(
      '<p><strong>Keine Treffer.</strong></p>'
      + '<p>Möglich ist auch: die Person ist zwar auf sporttech.io zu finden, '
      + 'aber nicht in einem Wettkampf, den diese Seite erfasst. '
      + 'Gesammelt werden Trampolin-Einzelwertungen aus Wettkämpfen in '
      + 'Deutschland ab 2024.</p>');
    return;
  }

  const gezeigt = treffer.slice(0, MAX_PERSONEN);

  ergebnisseLeeren();
  zustandLeeren();

  // --- Kopfzeile der Trefferliste ---
  const kopf = el('div', 'treffer-kopf');
  kopf.appendChild(el('h2', null,
    treffer.length === 1 ? 'Eine Person gefunden' : 'Gefundene Personen'));

  let hinweis = F_GANZ.format(treffer.length) + ' Treffer';
  if (treffer.length > gezeigt.length) {
    hinweis += ' · die ' + gezeigt.length + ' mit den meisten Wertungen werden'
      + ' gezeigt, bitte genauer eingeben';
  }
  kopf.appendChild(el('span', 'anzahl', hinweis));

  // Bei mehreren Treffern ein Knopf, um alle auf einmal auf- oder zuzuklappen.
  let alleKnopf = null;
  if (gezeigt.length > 1) {
    alleKnopf = el('button', 'alle-knopf', 'Alle aufklappen');
    alleKnopf.type = 'button';
    kopf.appendChild(alleKnopf);
  }
  knoten.ergebnisse.appendChild(kopf);

  // --- Die Personen, alle zugeklappt ---
  const bloecke = gezeigt.map(personBauen);
  for (const block of bloecke) {
    knoten.ergebnisse.appendChild(block);
  }

  if (alleKnopf) {
    const beschriftungSetzen = () => {
      const offen = bloecke.filter(b => b.open).length;
      alleKnopf.textContent = (offen === bloecke.length)
        ? 'Alle zuklappen'
        : 'Alle aufklappen';
    };
    alleKnopf.addEventListener('click', () => {
      const aufklappen = bloecke.some(b => !b.open);
      for (const b of bloecke) {
        b.open = aufklappen;
      }
      beschriftungSetzen();
    });
    // Beschriftung mitführen, wenn einzeln geklappt wird.
    for (const b of bloecke) {
      b.addEventListener('toggle', beschriftungSetzen);
    }
  }

  // Bei genau einem Treffer gibt es nichts zu wählen - dann gleich aufklappen.
  if (bloecke.length === 1) {
    bloecke[0].open = true;
  }
}

/** Entschärft Text, der in innerHTML landet. */
function textSicher(text) {
  const div = document.createElement('div');
  div.textContent = String(text || '');
  return div.innerHTML;
}

/* ------------------------------------------------------------- Farbschema */

const THEMA_SPEICHER = 'wertungssuche.thema';
const THEMEN = ['auto', 'light', 'dark'];
const THEMA_NAMEN = { auto: 'Automatisch', light: 'Hell', dark: 'Dunkel' };

function themaSetzen(thema) {
  if (thema === 'auto') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', thema);
  }
  knoten.themaText.textContent = THEMA_NAMEN[thema];
  try { localStorage.setItem(THEMA_SPEICHER, thema); } catch (e) { /* egal */ }
}

function themaStarten() {
  let gespeichert = 'auto';
  try {
    gespeichert = localStorage.getItem(THEMA_SPEICHER) || 'auto';
  } catch (e) { /* Privatmodus: dann eben automatisch */ }
  if (!THEMEN.includes(gespeichert)) gespeichert = 'auto';
  themaSetzen(gespeichert);

  knoten.themaSchalter.addEventListener('click', () => {
    const jetzt = document.documentElement.getAttribute('data-theme') || 'auto';
    const naechstes = THEMEN[(THEMEN.indexOf(jetzt) + 1) % THEMEN.length];
    themaSetzen(naechstes);
  });
}

/* ------------------------------------------------------------ Markierungen */

/**
 * Grenzen, ab denen eine Wertung grün markiert wird.
 *
 * Es gibt vier Sätze von Grenzen: "alle" gilt für jede Übung, die drei
 * übrigen nur für ihren Bereich. Ist im Bereich ein Feld gesetzt, ersetzt es
 * dort das Feld aus "alle" - so kann man etwa D ab 10 für alles verlangen,
 * im Finale aber D ab 12. null heißt: nicht gesetzt.
 *
 * Gespeichert im Browser, damit die Grenzen beim nächsten Besuch noch gelten.
 */
const MARKIERUNG_SPEICHER = 'wertungssuche.markierung';
const MARKIER_FELDER = ['d', 'e', 't', 'h', 'gesamt'];
const MARKIER_NAMEN = { d: 'D', e: 'E', t: 'T', h: 'H', gesamt: 'Gesamt' };
const BEREICHE = ['alle', 'u1', 'u2', 'finale'];
const BEREICH_NAMEN = { alle: 'Alle', u1: 'Übung 1', u2: 'Übung 2', finale: 'Finale' };

function leereGrenzen() {
  return { d: null, e: null, t: null, h: null, gesamt: null };
}
const grenzen = {
  alle: leereGrenzen(), u1: leereGrenzen(), u2: leereGrenzen(), finale: leereGrenzen()
};

/**
 * In welchen Bereich eine Übung gehört.
 *
 * Übung 1 und 2 sind die Übungen der Qualifikation, nach ihrer Nummer. Bei
 * drei oder vier Qualifikationsübungen zählen die späteren zu Übung 2.
 * Alles nach der Qualifikation ist "finale": Finale, Halbfinale, Team-Finale
 * und Qualifikation II (bei der WAGC der zweite Durchgang, also ebenfalls
 * eine Kür nach der Qualifikation).
 */
function bereichVon(w) {
  const durchgang = normalisieren(w.durchgang);
  if (durchgang === 'qualifikation') {
    return (w.uebung || 1) <= 1 ? 'u1' : 'u2';
  }
  return 'finale';
}

/** Die Grenze, die für ein Feld in einem Bereich gilt, oder null. */
function geltendeGrenze(bereich, feld) {
  const eigene = grenzen[bereich] && grenzen[bereich][feld];
  if (eigene !== null && eigene !== undefined) return eigene;
  return grenzen.alle[feld];
}

/**
 * Vergleich auf Tausendstel gerundet: 15.3 ist in der Gleitkommadarstellung
 * mitunter 15.299999… und würde eine Grenze von 15,3 sonst knapp verfehlen.
 */
function erreicht(wert, grenze) {
  return Math.round(wert * 1000) >= Math.round(grenze * 1000);
}

function zelleMarkieren(td) {
  const grenze = geltendeGrenze(td.dataset.bereich, td.dataset.feld);
  const treffer = grenze !== null && grenze !== undefined
    && erreicht(Number(td.dataset.wert), grenze);
  td.classList.toggle('erreicht', treffer);
  if (treffer) {
    td.title = MARKIER_NAMEN[td.dataset.feld] + ' erreicht die Grenze von '
      + F_DREI.format(grenze) + ' (' + BEREICH_NAMEN[td.dataset.bereich] + ')';
  } else {
    td.removeAttribute('title');
  }
}

function markierungenAnwenden() {
  for (const td of document.querySelectorAll('td[data-feld]')) {
    zelleMarkieren(td);
  }
}

/** "10,5" und "10.5" sind beides 10,5. Leer ist null, Unsinn ist NaN. */
function grenzeLesen(text) {
  const t = String(text || '').trim().replace(',', '.');
  if (t === '') return null;
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(t)) return NaN;
  return Number(t);
}

function grenzeAnzeigen(wert) {
  return F_DREI.format(wert).replace(/\./g, '');
}

/** Die Zusammenfassung in der zugeklappten Zeile. */
function markierungStandZeigen() {
  const teile = [];
  for (const b of BEREICHE) {
    const aktiv = MARKIER_FELDER
      .filter(f => grenzen[b][f] !== null)
      .map(f => MARKIER_NAMEN[f] + ' ≥ ' + grenzeAnzeigen(grenzen[b][f]));
    if (aktiv.length) teile.push(BEREICH_NAMEN[b] + ': ' + aktiv.join(', '));
  }
  document.getElementById('markierungStand').textContent = teile.length
    ? 'Grün markiert – ' + teile.join(' · ')
    : 'Keine Kriterien eingestellt.';
}

/**
 * In den Bereichszeilen zeigt ein leeres Feld als Platzhalter, welcher Wert
 * aus "Alle" dort gilt - sonst müsste man das im Kopf zusammensetzen.
 */
function platzhalterSetzen() {
  for (const feld of document.querySelectorAll('[data-grenze]')) {
    if (feld.dataset.bereich === 'alle') continue;
    const geerbt = grenzen.alle[feld.dataset.grenze];
    feld.placeholder = geerbt === null ? '' : grenzeAnzeigen(geerbt);
  }
}

function markierungSpeichern() {
  try {
    localStorage.setItem(MARKIERUNG_SPEICHER, JSON.stringify(grenzen));
  } catch (e) { /* Privatmodus: gilt dann nur bis zum Neuladen */ }
}

function markierungLaden() {
  let gespeichert;
  try {
    gespeichert = JSON.parse(localStorage.getItem(MARKIERUNG_SPEICHER) || '{}');
  } catch (e) {
    return; // kaputt oder gesperrt: ohne Grenzen anfangen
  }
  if (!gespeichert || typeof gespeichert !== 'object') return;

  // Die erste Fassung speicherte nur einen Satz Grenzen ohne Bereiche.
  // Der wird zu "alle".
  if (MARKIER_FELDER.some(f => f in gespeichert)) {
    gespeichert = { alle: gespeichert };
  }
  for (const b of BEREICHE) {
    const satz = gespeichert[b] || {};
    for (const f of MARKIER_FELDER) {
      if (typeof satz[f] === 'number' && isFinite(satz[f])) {
        grenzen[b][f] = satz[f];
      }
    }
  }
}

/** Kopfzeile und je Bereich eine Zeile mit fünf Feldern. */
function markierungRasterBauen(raster) {
  raster.appendChild(el('span', 'raster-ecke'));
  for (const f of MARKIER_FELDER) {
    raster.appendChild(el('span', 'feld-titel raster-kopf', MARKIER_NAMEN[f] + ' ab'));
  }

  for (const b of BEREICHE) {
    raster.appendChild(el('span', 'raster-bereich' + (b === 'alle' ? ' raster-alle' : ''),
      BEREICH_NAMEN[b]));
    for (const f of MARKIER_FELDER) {
      const feld = el('input', 'feld-klein');
      feld.type = 'text';
      feld.inputMode = 'decimal';
      feld.autocomplete = 'off';
      feld.dataset.bereich = b;
      feld.dataset.grenze = f;
      feld.setAttribute('aria-label', BEREICH_NAMEN[b] + ', ' + MARKIER_NAMEN[f] + ' ab');
      if (grenzen[b][f] !== null) feld.value = grenzeAnzeigen(grenzen[b][f]);
      raster.appendChild(feld);
    }
  }
}

function markierungStarten() {
  const raster = document.getElementById('markierungRaster');
  const hinweis = document.getElementById('markierungHinweis');

  markierungLaden();
  markierungRasterBauen(raster);
  const felder = [...raster.querySelectorAll('[data-grenze]')];

  const fehlerZeigen = () => {
    const falsche = felder.some(f => f.getAttribute('aria-invalid') === 'true');
    hinweis.textContent = falsche ? 'Bitte nur Zahlen eintragen, zum Beispiel 15,5.' : '';
    hinweis.className = 'nachladen-hinweis' + (falsche ? ' fehler' : '');
  };

  const allesAuffrischen = () => {
    markierungSpeichern();
    markierungStandZeigen();
    platzhalterSetzen();
    markierungenAnwenden();
  };

  // Ein Zuhörer für das ganze Raster statt zwanzig einzelne.
  raster.addEventListener('input', ereignis => {
    const feld = ereignis.target;
    if (!feld.dataset || !feld.dataset.grenze) return;

    const wert = grenzeLesen(feld.value);
    const ungueltig = Number.isNaN(wert);
    feld.setAttribute('aria-invalid', ungueltig ? 'true' : 'false');
    fehlerZeigen();
    if (ungueltig) return; // die alte Grenze gilt weiter

    grenzen[feld.dataset.bereich][feld.dataset.grenze] = wert;
    allesAuffrischen();
  });

  document.getElementById('markierungLeeren').addEventListener('click', () => {
    for (const feld of felder) {
      feld.value = '';
      feld.setAttribute('aria-invalid', 'false');
    }
    for (const b of BEREICHE) grenzen[b] = leereGrenzen();
    fehlerZeigen();
    allesAuffrischen();
  });

  markierungStandZeigen();
  platzhalterSetzen();
}

/* ----------------------------------------------------------------- Starten */

async function starten() {
  themaStarten();
  markierungStarten();

  knoten.feld.disabled = true;
  zustandZeigen('<p class="punkte">Daten werden geladen</p>');

  try {
    const [meta, personen] = await Promise.all([
      jsonHolen('meta.json'),
      jsonHolen('personen.json')
    ]);

    speicher.meta = meta;
    speicher.personen = personen;

    // Die Vergleichsformen einmal vorberechnen - danach ist jede Suche
    // nur noch ein Durchlauf über ein Feld von Zeichenketten.
    for (const p of personen) {
      p._teile = suchformen(p.vorname, p.nachname);
      p._sortName = normalisieren(p.nachname) + ' ' + normalisieren(p.vorname);
    }

    knoten.bestand.textContent =
      F_GANZ.format(meta.anzahlPersonen) + ' Personen · '
      + F_GANZ.format(meta.anzahlWertungen) + ' Wertungen · '
      + F_GANZ.format(meta.anzahlEvents) + ' Wettkämpfe';

    knoten.fussStand.textContent =
      'Daten zuletzt aktualisiert am ' + zeitpunktAnzeigen(meta.aktualisiert) + '.';

    knoten.feld.disabled = false;
    zustandLeeren();

    // Eine Suche in der Adresse erlaubt das Verlinken von Ergebnissen:
    // index.html?name=müller
    const parameter = new URLSearchParams(location.search);
    const vorgabe = parameter.get('name');
    if (vorgabe) {
      knoten.feld.value = vorgabe;
      suchen();
    }
    knoten.feld.focus({ preventScroll: true });

  } catch (fehler) {
    knoten.bestand.textContent = '';
    zustandZeigen(
      '<p><strong>Die Daten konnten nicht geladen werden.</strong></p>'
      + '<p>' + textSicher(fehler.message) + '</p>'
      + '<p>Mögliche Gründe:</p>'
      + '<ul>'
      + '<li>Die Seite wurde direkt aus dem Dateisystem geöffnet. '
      + 'Browser verbieten dabei das Nachladen von Dateien – '
      + 'stattdessen einen kleinen Webserver benutzen, zum Beispiel '
      + '<code>python -m http.server</code> im Ordner <code>docs</code>.</li>'
      + '<li>Der Crawler ist noch nicht gelaufen, dann fehlt <code>data/</code>.</li>'
      + '<li>Keine Verbindung.</li>'
      + '</ul>', true);
  }
}

/* ------------------------------------------------- Wettkampf nachladen --- */

/** Das Repository, in dem der Crawler und diese Seite liegen. */
const REPO = 'thebestjonkai/Wertungssuche-Sporttech';

/**
 * Dieselbe Erkennung wie im Crawler (Main.eventIdAus): Muster 8-4-4-4-12.
 *
 * Bewusst nicht die strenge UUID-Form - sporttech.io benutzt Gruppen wie
 * "4770" an der Stelle, an der eine echte UUID Version und Variante kodiert.
 */
const EVENT_ID_MUSTER =
  /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;

/** Holt alle Event-IDs aus einem Text, ohne Dubletten. */
function eventIdsAus(text) {
  const treffer = String(text || '').match(EVENT_ID_MUSTER) || [];
  return [...new Set(treffer.map(id => id.toLowerCase()))];
}

/**
 * Baut die vorausgefüllte GitHub-Nachricht und öffnet sie.
 *
 * Warum der Umweg: diese Seite ist eine statische Datei. Sie kann keinen
 * Zugangsschlüssel verwahren, ohne ihn für jeden lesbar zu machen, und darf
 * den Crawler deshalb nicht selbst starten. Über ein GitHub-Issue übernimmt
 * GitHub die Anmeldung - die Seite muss nur den Text vorbereiten.
 */
function nachladenStarten() {
  const linkFeld = document.getElementById('nachladenLink');
  const passwortFeld = document.getElementById('nachladenPasswort');
  const hinweis = document.getElementById('nachladenHinweis');

  const ids = eventIdsAus(linkFeld.value);
  const passwort = passwortFeld.value.trim();

  const meldung = (text, istFehler) => {
    hinweis.textContent = text;
    hinweis.className = 'nachladen-hinweis' + (istFehler ? ' fehler' : '');
  };

  if (ids.length === 0) {
    meldung('In dem Link steckt keine Event-Nummer. Bitte die komplette '
      + 'Adresse von sporttech.io einfügen, zum Beispiel '
      + 'https://sporttech.io/events/…/ovs/', true);
    linkFeld.focus();
    return;
  }
  if (passwort === '') {
    meldung('Bitte das Passwort eintragen.', true);
    passwortFeld.focus();
    return;
  }

  const titel = 'Crawler: Wettkampf nachladen';
  const text =
    'Passwort: ' + passwort + '\n\n'
    + 'Event:\n'
    + ids.map(id => 'https://sporttech.io/events/' + id + '/ovs/').join('\n')
    + '\n\n---\nAutomatisch erzeugt von der Wertungssuche. '
    + 'Zum Starten unten auf den grünen Knopf klicken.';

  const adresse = 'https://github.com/' + REPO + '/issues/new'
    + '?title=' + encodeURIComponent(titel)
    + '&body=' + encodeURIComponent(text);

  window.open(adresse, '_blank', 'noopener');

  meldung(ids.length === 1
    ? 'GitHub wurde geöffnet. Dort noch einmal auf den grünen Knopf – dann läuft es.'
    : ids.length + ' Wettkämpfe vorbereitet. Auf GitHub noch einmal bestätigen.',
    false);
}

function nachladenVerdrahten() {
  const knopf = document.getElementById('nachladenKnopf');
  if (!knopf) {
    return;
  }
  knopf.addEventListener('click', nachladenStarten);

  // Enter in einem der beiden Felder startet ebenfalls.
  for (const id of ['nachladenLink', 'nachladenPasswort']) {
    document.getElementById(id).addEventListener('keydown', ereignis => {
      if (ereignis.key === 'Enter') {
        ereignis.preventDefault();
        nachladenStarten();
      }
    });
  }
}

/* -------------------------------------------------------------- Verdrahtung */

// Kleine Verzögerung beim Tippen: so wird nicht nach jedem Buchstaben die
// ganze Liste durchgegangen und neu gezeichnet.
let tippBremse = null;
knoten.feld.addEventListener('input', () => {
  clearTimeout(tippBremse);
  tippBremse = setTimeout(suchen, 140);
});

knoten.feld.addEventListener('keydown', ereignis => {
  if (ereignis.key === 'Enter') {
    clearTimeout(tippBremse);
    suchen();
  }
  if (ereignis.key === 'Escape') {
    knoten.feld.value = '';
    suchen();
  }
});

knoten.leeren.addEventListener('click', () => {
  knoten.feld.value = '';
  knoten.feld.focus();
  suchen();
});

nachladenVerdrahten();
starten();
