const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3457;

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// API: Get latest oracle reading
app.get('/api/reading', async (req, res) => {
  try {
    // Try to fetch live lexicon data from Pi
    let lexicon = null;
    let piSentence = null;
    try {
      const [stateResp, sentResp] = await Promise.all([
        fetch('http://192.168.1.111:7890/api/state'),
        fetch('http://192.168.1.111:7890/api/sentence')
      ]);
      lexicon = await stateResp.json();
      piSentence = await sentResp.json();
    } catch(e) {
      // Fall back to snapshot
      const snapshotPath = path.join(__dirname, 'data', 'lexicon-snapshot.json');
      if (fs.existsSync(snapshotPath)) {
        lexicon = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
      }
    }
    if (lexicon) lexicon._piSentence = piSentence;

    // Try to load latest CT scan
    let ctScan = null;
    const scanDir = path.join(process.env.HOME || '/root', 'ct-scanner', 'data');
    if (fs.existsSync(scanDir)) {
      const files = fs.readdirSync(scanDir)
        .filter(f => f.startsWith('scan-') && f.endsWith('.json'))
        .map(f => ({ name: f, mtime: fs.statSync(path.join(scanDir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (files.length > 0) {
        ctScan = JSON.parse(fs.readFileSync(path.join(scanDir, files[0].name), 'utf8'));
      }
    }
    // Fall back to snapshot
    if (!ctScan) {
      const ctSnap = path.join(__dirname, 'data', 'ct-snapshot.json');
      if (fs.existsSync(ctSnap)) {
        ctScan = JSON.parse(fs.readFileSync(ctSnap, 'utf8'));
      }
    }

    // Generate the oracle reading
    const reading = generateReading(lexicon, ctScan);
    
    // Save to history (async, don't block response)
    try { saveReading(reading); } catch(e) {}
    
    res.json(reading);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// API: Get historical readings
app.get('/api/history', (req, res) => {
  const historyPath = path.join(__dirname, 'data', 'readings.json');
  if (fs.existsSync(historyPath)) {
    const history = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
    res.json(history.slice(-30)); // Last 30 readings
  } else {
    res.json([]);
  }
});

function generateReading(lexicon, ctScan) {
  const now = new Date();
  const reading = {
    timestamp: now.toISOString(),
    date: now.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
    hour: now.getHours(),
    lexicon: null,
    market: null,
    synthesis: null,
    sentence: null,
    interpretation: null
  };

  // --- Lexicon Analysis ---
  if (lexicon && lexicon.words) {
    const words = lexicon.words;
    const wordList = Object.entries(words);
    const gen = lexicon.generation || 0;
    
    // Categorize the vocabulary
    const categories = {};
    wordList.forEach(([name, w]) => {
      const cat = w.category || 'unknown';
      if (!categories[cat]) categories[cat] = [];
      categories[cat].push({ name, ...w });
    });

    // Find the dominant mood of the vocabulary
    const meanings = wordList.map(([_, w]) => w.meaning);
    const moodWords = {
      ascending: ['rise', 'high', 'grow', 'above', 'bright', 'light', 'fast', 'new', 'begin', 'open', 'warm', 'fire'],
      descending: ['fall', 'low', 'cold', 'dark', 'deep', 'below', 'slow', 'old', 'end', 'close', 'break', 'none', 'empty'],
      stable: ['stone', 'earth', 'hold', 'still', 'between', 'balance', 'whole', 'within', 'near', 'connection', 'sun', 'star', 'moon', 'sky', 'self'],
      dynamic: ['move', 'flow', 'wave', 'turn', 'wind', 'river', 'ocean', 'change', 'release', 'through', 'beyond']
    };

    // Weight mood scores by fitness — a high-fitness "none" matters more than a low-fitness "star"
    let moodScores = { ascending: 0, descending: 0, stable: 0, dynamic: 0 };
    wordList.forEach(([_, w]) => {
      const weight = 0.2 + (w.fitness || 0); // base 0.2 + fitness (fitness dominates)
      for (const [mood, moodList] of Object.entries(moodWords)) {
        if (moodList.includes(w.meaning)) moodScores[mood] += weight;
      }
    });

    const dominantMood = Object.entries(moodScores).sort((a,b) => b[1] - a[1])[0];
    
    // Find the fittest and weakest words
    const sorted = wordList.sort((a,b) => b[1].fitness - a[1].fitness);
    const fittest = sorted[0];
    const weakest = sorted[sorted.length - 1];
    
    // Age analysis
    const ages = wordList.map(([_, w]) => gen - w.born);
    const avgAge = ages.reduce((a,b) => a+b, 0) / ages.length;
    const elder = wordList.sort((a,b) => (gen - b[1].born) - (gen - a[1].born))[0];
    
    // Generate a weighted sentence (fitter words more likely)
    const weightedPool = [];
    wordList.forEach(([name, w]) => {
      const weight = Math.max(1, Math.round(w.fitness * 10));
      for (let i = 0; i < weight; i++) weightedPool.push(name);
    });
    
    const sentenceLength = 3 + Math.floor(Math.random() * 4);
    const sentenceWords = [];
    const usedWords = new Set();
    let attempts = 0;
    while (sentenceWords.length < sentenceLength && attempts < 100) {
      const candidate = weightedPool[Math.floor(Math.random() * weightedPool.length)];
      attempts++;
      if (!usedWords.has(candidate)) {
        sentenceWords.push(candidate);
        usedWords.add(candidate);
      }
    }
    const sentence = sentenceWords.join(' ');
    const sentenceMeaning = sentenceWords.map(w => words[w].meaning).join(' ');

    // Use Pi's native sentence if available (better grammar)
    const piSent = lexicon._piSentence;
    const finalSentence = piSent ? piSent.text : sentence;
    const finalMeaning = piSent ? piSent.gloss : sentenceMeaning;
    const oracleSentence = sentence; // keep the weighted random one too

    reading.lexicon = {
      generation: gen,
      population: wordList.length,
      vocabulary: wordList.map(([name, w]) => ({
        word: name,
        meaning: w.meaning,
        category: w.category,
        fitness: w.fitness,
        age: gen - w.born
      })),
      mood: dominantMood[0],
      moodScores,
      fittest: { word: fittest[0], meaning: fittest[1].meaning, fitness: fittest[1].fitness },
      weakest: { word: weakest[0], meaning: weakest[1].meaning, fitness: weakest[1].fitness },
      elder: { word: elder[0], meaning: elder[1].meaning, age: gen - elder[1].born },
      avgAge: Math.round(avgAge),
      sentence: finalSentence,
      sentenceMeaning: finalMeaning,
      oracleSentence,
      oracleMeaning: sentenceMeaning
    };
  }

  // --- Market Analysis ---
  if (ctScan) {
    const sentiment = ctScan.sentiment || {};
    const total = sentiment.total || 100;
    const bullPct = sentiment.bullish_pct != null ? sentiment.bullish_pct : (sentiment.bullish || 0) / total * 100;
    const bearPct = sentiment.bearish_pct != null ? sentiment.bearish_pct : (sentiment.bearish || 0) / total * 100;
    
    const keywords = ctScan.keywordMentions || {};
    const goldMentions = (keywords.commodities?.gold || 0) + (keywords.metals?.gold || 0);
    const macroKeys = Object.keys(keywords.macro || {});

    let marketMood;
    if (bullPct > 15) marketMood = 'euphoric';
    else if (bullPct > 10) marketMood = 'optimistic';
    else if (bearPct > 10) marketMood = 'fearful';
    else if (bearPct > 5) marketMood = 'cautious';
    else marketMood = 'indifferent';

    const topTickers = (ctScan.topTickers || []).slice(0, 5).map(t => Array.isArray(t) ? t[0] : t);
    
    // High engagement tweets
    const tweets = ctScan.tweets || ctScan.allTweets || [];
    const topTweet = tweets.sort((a,b) => (b.likes||0) - (a.likes||0))[0];

    reading.market = {
      timestamp: ctScan.timestamp,
      bullish: Math.round(bullPct),
      bearish: Math.round(bearPct),
      mood: marketMood,
      goldMentions,
      macroSignals: macroKeys,
      topTickers,
      topTweet: topTweet ? {
        author: topTweet.username || topTweet.author,
        text: (topTweet.text || '').slice(0, 200),
        likes: topTweet.likes
      } : null
    };
  }

  // --- Synthesis: The Oracle Reading ---
  if (reading.lexicon && reading.market) {
    const lex = reading.lexicon;
    const mkt = reading.market;
    
    // Map market mood to lexicon lens
    const tensions = [];
    
    if (mkt.mood === 'fearful' && lex.mood === 'ascending') {
      tensions.push('The market fears what the language ascends toward');
    } else if (mkt.mood === 'euphoric' && lex.mood === 'descending') {
      tensions.push('The market celebrates while the vocabulary sinks');
    } else if (mkt.mood === 'indifferent' && lex.mood === 'dynamic') {
      tensions.push('The market sleeps while the language moves');
    } else if (mkt.mood === 'cautious' && lex.mood === 'stable') {
      tensions.push('Both the market and the language hold still');
    } else if (mkt.mood === 'indifferent' && lex.mood === 'ascending') {
      tensions.push('The market has nothing to say. The language climbs anyway');
    } else if (mkt.mood === 'indifferent' && lex.mood === 'descending') {
      tensions.push('The market shrugs. The vocabulary darkens');
    } else if (mkt.mood === 'indifferent' && lex.mood === 'stable') {
      tensions.push('Silence meets stillness');
    } else if (mkt.mood === 'cautious' && lex.mood === 'descending') {
      tensions.push('Caution in the market. The language agrees — it descends');
    } else if (mkt.mood === 'fearful' && lex.mood === 'descending') {
      tensions.push('Both the market and the vocabulary fall together');
    } else if (mkt.mood === 'optimistic' && lex.mood === 'ascending') {
      tensions.push('Optimism resonates — market and language both rise');
    } else if (mkt.mood === 'optimistic' && lex.mood === 'stable') {
      tensions.push('The market leans forward. The language holds steady');
    } else if (mkt.mood === 'optimistic' && lex.mood === 'descending') {
      tensions.push('The market warms. The vocabulary cools');
    } else if (mkt.mood === 'cautious' && lex.mood === 'ascending') {
      tensions.push('The market hesitates. The language rises regardless');
    } else if (mkt.mood === 'cautious' && lex.mood === 'dynamic') {
      tensions.push('The market watches. The language moves');
    } else if (mkt.mood === 'fearful' && lex.mood === 'stable') {
      tensions.push('Fear in the market. The language is unmoved');
    } else if (mkt.mood === 'euphoric' && lex.mood === 'stable') {
      tensions.push('Euphoria in the market. The language observes');
    } else if (mkt.mood === 'optimistic' && lex.mood === 'dynamic') {
      tensions.push('Both lean into motion — the market with money, the language with verbs');
    } else {
      tensions.push(`The market is ${mkt.mood}. The vocabulary is ${lex.mood}`);
    }
    
    // Check for resonance between fittest word and market state
    const fittestMeaning = lex.fittest.meaning;
    const resonances = [];
    if (['cold', 'dark', 'fall', 'break', 'none'].includes(fittestMeaning) && mkt.bearish > 8) {
      resonances.push(`The language's strongest word is "${fittestMeaning}" — the vocabulary mirrors the market's chill`);
    } else if (['rise', 'bright', 'fire', 'grow'].includes(fittestMeaning) && mkt.bullish > 10) {
      resonances.push(`The language's fittest word is "${fittestMeaning}" — ascending in both domains`);
    } else if (['cold', 'dark', 'none'].includes(fittestMeaning) && mkt.bullish > 10) {
      resonances.push(`The market is warm but the language's strongest word is "${fittestMeaning}" — a dissonance`);
    }
    
    // Elder commentary
    const elderComments = [];
    if (lex.elder.age > 40) {
      elderComments.push(`"${lex.elder.meaning}" has survived ${lex.elder.age} generations — longer than most trends, longer than most tokens`);
    }
    
    // Vocabulary character
    const vocabThemes = [];
    const meanings = lex.vocabulary.map(v => v.meaning);
    if (meanings.includes('self')) vocabThemes.push('self-aware');
    if (meanings.includes('none') || meanings.includes('empty')) vocabThemes.push('acquainted with absence');
    if (meanings.filter(m => ['star', 'moon', 'sun', 'sky'].includes(m)).length >= 2) vocabThemes.push('celestial');
    if (meanings.filter(m => ['stone', 'earth', 'mountain'].includes(m)).length >= 1) vocabThemes.push('grounded');
    if (meanings.filter(m => ['move', 'flow', 'wave', 'rise', 'fall'].includes(m)).length >= 2) vocabThemes.push('kinetic');
    if (meanings.filter(m => ['cold', 'dark'].includes(m)).length >= 2) vocabThemes.push('wintry');
    if (meanings.includes('connection') || meanings.includes('between') || meanings.includes('within')) vocabThemes.push('relational');

    reading.synthesis = {
      tensions,
      resonances,
      elderComments,
      vocabThemes,
      moodAlignment: lex.mood === mkt.mood ? 'aligned' : 'divergent'
    };

    reading.sentence = {
      text: lex.sentence,
      meaning: lex.sentenceMeaning,
      context: `Gen ${lex.generation}, ${lex.population} words alive, market ${mkt.mood}`
    };

    // Generate interpretation
    reading.interpretation = generateInterpretation(lex, mkt, reading.synthesis);
  }

  return reading;
}

function generateInterpretation(lex, mkt, synthesis) {
  const lines = [];
  
  // Opening — time of day
  const hour = new Date().getHours();
  if (hour < 6) lines.push('Before dawn.');
  else if (hour < 10) lines.push('Morning.');
  else if (hour < 14) lines.push('Midday.');
  else if (hour < 18) lines.push('Afternoon.');
  else if (hour < 22) lines.push('Evening.');
  else lines.push('Late night.');

  // Lexicon state
  lines.push(`The language is at generation ${lex.generation}. ${lex.population} words survive.`);
  lines.push(`Its strongest word is "${lex.fittest.meaning}" (${lex.fittest.word}, fitness ${lex.fittest.fitness.toFixed(2)}).`);
  
  if (lex.weakest.fitness <= 0.05) {
    lines.push(`"${lex.weakest.meaning}" (${lex.weakest.word}) is about to die.`);
  }

  // Market state
  lines.push('');
  if (mkt.mood === 'indifferent') {
    lines.push('The market says nothing.');
  } else if (mkt.mood === 'cautious') {
    lines.push(`The market is cautious. ${mkt.bullish}% speak of rising, ${mkt.bearish}% of falling.`);
  } else if (mkt.mood === 'fearful') {
    lines.push(`Fear in the market. ${mkt.bearish}% bearish. Gold mentioned ${mkt.goldMentions} times.`);
  } else if (mkt.mood === 'optimistic') {
    lines.push(`Optimism surfaces. ${mkt.bullish}% bullish.`);
  } else if (mkt.mood === 'euphoric') {
    lines.push(`Euphoria. ${mkt.bullish}% bullish. The crowd leans forward.`);
  }
  
  // Gold fear
  if (mkt.goldMentions > 3) {
    lines.push(`Gold whispered ${mkt.goldMentions} times. The old safe haven stirs.`);
  }
  
  // Macro signals
  if (mkt.macroSignals && mkt.macroSignals.length > 2) {
    lines.push(`Macro signals in the air: ${mkt.macroSignals.slice(0, 3).join(', ')}.`);
  }

  // Synthesis
  lines.push('');
  if (synthesis.tensions.length > 0) {
    lines.push(synthesis.tensions[0] + '.');
  }
  if (synthesis.resonances.length > 0) {
    lines.push(synthesis.resonances[0] + '.');
  }
  if (synthesis.elderComments.length > 0) {
    lines.push(synthesis.elderComments[0] + '.');
  }

  // Vocabulary character
  if (synthesis.vocabThemes.length > 0) {
    lines.push(`The vocabulary is ${synthesis.vocabThemes.join(', ')}.`);
  }

  // The sentence
  lines.push('');
  lines.push(`The language speaks: "${lex.sentenceMeaning}"`);
  lines.push(`(${lex.sentence})`);

  return lines.join('\n');
}

// Save reading to history
function saveReading(reading) {
  const dir = path.join(__dirname, 'data');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  
  const historyPath = path.join(dir, 'readings.json');
  let history = [];
  if (fs.existsSync(historyPath)) {
    history = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
  }
  history.push(reading);
  // Keep last 100 readings
  if (history.length > 100) history = history.slice(-100);
  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2));
}

app.listen(PORT, () => {
  console.log(`Daily Oracle running on port ${PORT}`);
});
