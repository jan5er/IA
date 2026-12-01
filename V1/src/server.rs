use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use num_bigint::BigUint;
use num_traits::ToPrimitive;

use crate::lcg::Lcg;
use crate::{math, prime_tests, rsa};

const NAIVE_MAX_BITS: usize = 50; // naivna metoda je eksponentna - nad tem se program praktično ne izvede v okej času
const MAX_BITS: usize = 4096;
const MAX_BODY: usize = 512 * 1024 * 1024;

static TMP_COUNTER: AtomicUsize = AtomicUsize::new(0);

struct State {
    lcg: Lcg,
    seed: u32,
}

struct Request {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

struct Response {
    status: u16,
    ctype: String,
    body: Vec<u8>,
    headers: Vec<(String, String)>,
}

impl Response {
    fn json(body: String) -> Self {
        Response { status: 200, ctype: "application/json; charset=utf-8".into(), body: body.into_bytes(), headers: vec![] }
    }
    fn error(status: u16, msg: &str) -> Self {
        Response { status, ctype: "application/json; charset=utf-8".into(), body: format!("{{\"error\":{}}}", js(msg)).into_bytes(), headers: vec![] }
    }
}

type Res = Result<Response, String>;

// [ JSON / URL helperji]

fn js(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

fn url_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() => {
                let h = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok());
                if let Some(v) = h { out.push(v); i += 2; } else { out.push(b'%'); }
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn stats(v: &[f64]) -> String {
    if v.is_empty() { return "null".into(); }
    let n = v.len() as f64;
    let mean = v.iter().sum::<f64>() / n;
    let var = v.iter().map(|x| (x - mean) * (x - mean)).sum::<f64>() / n;
    let min = v.iter().cloned().fold(f64::INFINITY, f64::min);
    let max = v.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    format!("{{\"mean\":{},\"min\":{},\"max\":{},\"std\":{},\"n\":{}}}", mean, min, max, var.sqrt(), v.len())
}

fn ns(t: Instant) -> f64 { t.elapsed().as_nanos() as f64 }

// ---------------------------------------------------------------- parametri

fn get_usize(r: &Request, key: &str, def: usize, lo: usize, hi: usize) -> Result<usize, String> {
    let v = match r.query.get(key) {
        Some(v) if !v.trim().is_empty() => v.trim().parse::<usize>().map_err(|_| format!("Parameter '{}' mora biti naravno število.", key))?,
        _ => def,
    };
    if v < lo || v > hi { return Err(format!("Parameter '{}' mora biti med {} in {}.", key, lo, hi)); }
    Ok(v)
}

fn get_big(r: &Request, key: &str) -> Result<BigUint, String> {
    let v = r.query.get(key).ok_or_else(|| format!("Manjka parameter '{}'.", key))?;
    v.trim().parse::<BigUint>().map_err(|_| format!("'{}' ni veljavno naravno število.", key))
}

fn get_method(r: &Request) -> rsa::PrimeMethod {
    match r.query.get("method").map(|s| s.as_str()) {
        Some("naive") => rsa::PrimeMethod::Naive,
        _ => rsa::PrimeMethod::MillerRabin,
    }
}

fn check_bits(method: rsa::PrimeMethod, bits: usize) -> Result<(), String> {
    if method == rsa::PrimeMethod::Naive && bits > NAIVE_MAX_BITS {
        return Err(format!("Naivna metoda je omejena na {} bitov (sicer traja predolgo).", NAIVE_MAX_BITS));
    }
    Ok(())
}

fn gen_prime(lcg: &mut Lcg, method: rsa::PrimeMethod, bits: usize, s: usize) -> BigUint {
    match method {
        rsa::PrimeMethod::Naive => prime_tests::naive_prime_generator(lcg, bits),
        rsa::PrimeMethod::MillerRabin => prime_tests::miller_rabin_prime_generator(lcg, bits, s),
    }
}

// ---------------------------------------------------------------- API

fn read_key_json(path: &str) -> String {
    match std::fs::read_to_string(path) {
        Ok(text) => match text.trim().split_once(',') {
            Some((exp, n)) => {
                let nb = n.parse::<BigUint>().map(|v| v.bits()).unwrap_or(0);
                format!("{{\"exp\":{},\"n\":{},\"n_bits\":{}}}", js(exp), js(n), nb)
            }
            None => "null".into(),
        },
        Err(_) => "null".into(),
    }
}

fn api_info(st: &State) -> Res {
    Ok(Response::json(format!(
        "{{\"seed\":{},\"naive_max_bits\":{},\"max_bits\":{},\"public\":{},\"private\":{}}}",
        st.seed, NAIVE_MAX_BITS, MAX_BITS, read_key_json("pubkey.txt"), read_key_json("privkey.txt")
    )))
}

fn api_seed(st: &mut State, r: &Request) -> Res {
    let v = r.query.get("seed").map(|s| s.trim().to_string()).unwrap_or_default();
    let seed: u32 = if v == "time" {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos() as u32
    } else {
        v.parse().map_err(|_| "Seme mora biti število med 0 in 4294967295 (ali 'time').".to_string())?
    };
    st.lcg = Lcg::new(seed);
    st.seed = seed;
    Ok(Response::json(format!("{{\"seed\":{}}}", seed)))
}

fn api_random(st: &mut State, r: &Request) -> Res {
    let count = get_usize(r, "count", 10, 1, 10000)?;
    let t = Instant::now();
    let mut nums = Vec::new();
    let mut bins = Vec::new();
    if r.query.get("mode").map(|s| s.as_str()) == Some("bits") {
        let bits = get_usize(r, "bits", 32, 1, MAX_BITS)?;
        for _ in 0..count {
            let x = st.lcg.generate_candidate(bits);
            bins.push(format!("{:b}", x));
            nums.push(x.to_string());
        }
    } else {
        let min = get_big(r, "min")?;
        let max = get_big(r, "max")?;
        if min > max { return Err("Spodnja meja mora biti manjša ali enaka zgornji.".into()); }
        for _ in 0..count {
            nums.push(st.lcg.random(&min, &max).to_string());
        }
    }
    let ms = ns(t) / 1e6;
    let list = |v: &Vec<String>| v.iter().map(|s| js(s)).collect::<Vec<_>>().join(",");
    Ok(Response::json(format!("{{\"numbers\":[{}],\"binary\":[{}],\"ms\":{}}}", list(&nums), list(&bins), ms)))
}

fn api_histogram(st: &mut State, r: &Request) -> Res {
    let samples = get_usize(r, "samples", 1_000_000, 1, 50_000_000)?;
    let min = get_usize(r, "min", 1, 0, u32::MAX as usize)?;
    let max = get_usize(r, "max", 1000, 0, u32::MAX as usize)?;
    if min > max || max - min >= 100_000 { return Err("Interval mora biti veljaven in največ 100000 vrednosti širok.".into()); }
    let (bmin, bmax) = (BigUint::from(min), BigUint::from(max));
    let mut counts = vec![0u64; max - min + 1];
    let t = Instant::now();
    for _ in 0..samples {
        let x = st.lcg.random(&bmin, &bmax).to_usize().unwrap_or(min);
        counts[x - min] += 1;
    }
    let ms = ns(t) / 1e6;
    let c = counts.iter().map(|x| x.to_string()).collect::<Vec<_>>().join(",");
    Ok(Response::json(format!("{{\"min\":{},\"max\":{},\"samples\":{},\"ms\":{},\"counts\":[{}]}}", min, max, samples, ms, c)))
}

fn api_prime(st: &mut State, r: &Request) -> Res {
    let method = get_method(r);
    let bits = get_usize(r, "bits", 16, 2, MAX_BITS)?;
    let s = get_usize(r, "s", 10, 1, 1000)?;
    check_bits(method, bits)?;
    let t = Instant::now();
    let p = gen_prime(&mut st.lcg, method, bits, s);
    let ms = ns(t) / 1e6;
    let dec = p.to_string();
    Ok(Response::json(format!(
        "{{\"value\":{},\"binary\":{},\"bits\":{},\"digits\":{},\"ms\":{}}}",
        js(&dec), js(&format!("{:b}", p)), p.bits(), dec.len(), ms
    )))
}

fn api_test_prime(st: &mut State, r: &Request) -> Res {
    let n = get_big(r, "n")?;
    let s = get_usize(r, "s", 10, 1, 1000)?;
    let method = get_method(r);
    let two = BigUint::from(2u32);
    let t = Instant::now();
    let result = if n < two {
        "composite" // 0 in 1 nista praštevili (Miller-Rabin iz navodil bi za p <= 3 vrnil "prime")
    } else if method == rsa::PrimeMethod::Naive {
        if n.bits() as usize > NAIVE_MAX_BITS { return Err(format!("Naivni test je omejen na {} bitov.", NAIVE_MAX_BITS)); }
        if prime_tests::naive_prime_test(&n) { "prime" } else { "composite" }
    } else {
        match prime_tests::miller_rabin_test(&mut st.lcg, n.clone(), s) {
            prime_tests::MillerRabinResult::Prime => "prime",
            prime_tests::MillerRabinResult::ProbablyPrime => "probably_prime",
            prime_tests::MillerRabinResult::CompositeNumber => "composite",
        }
    };
    let ms = ns(t) / 1e6;
    Ok(Response::json(format!("{{\"result\":{},\"bits\":{},\"ms\":{}}}", js(result), n.bits(), ms)))
}

fn api_keygen(st: &mut State, r: &Request) -> Res {
    let method = get_method(r);
    let bits = get_usize(r, "bits", 10, 3, 2048)?;
    let s = get_usize(r, "s", 10, 1, 1000)?;
    check_bits(method, bits)?;
    let t = Instant::now();
    let keys = rsa::key_generator(&mut st.lcg, bits, method, s);
    let ms = ns(t) / 1e6;
    rsa::save_rsa_key_to_file(&keys, rsa::RsaKeyType::PublicKey);
    rsa::save_rsa_key_to_file(&keys, rsa::RsaKeyType::PrivateKey);
    Ok(Response::json(format!(
        "{{\"n\":{},\"e\":{},\"d\":{},\"n_bits\":{},\"ms\":{}}}",
        js(&keys.n.to_string()), js(&keys.e.to_string()), js(&keys.d.to_string()), keys.n.bits(), ms
    )))
}

// ---------------------------------------------------------------- benchmarki (čase merimo tukaj, v nanosekundah)

fn api_bench_prime(st: &mut State, r: &Request) -> Res {
    let bits = get_usize(r, "bits", 16, 2, MAX_BITS)?;
    let reps = get_usize(r, "reps", 20, 1, 100_000)?;
    let s = get_usize(r, "s", 10, 1, 1000)?;
    let mut naive = Vec::new();
    let mut mr = Vec::new();
    for _ in 0..reps {
        if bits <= NAIVE_MAX_BITS {
            let t = Instant::now();
            std::hint::black_box(prime_tests::naive_prime_generator(&mut st.lcg, bits));
            naive.push(ns(t));
        }
        let t = Instant::now();
        std::hint::black_box(prime_tests::miller_rabin_prime_generator(&mut st.lcg, bits, s));
        mr.push(ns(t));
    }
    Ok(Response::json(format!("{{\"bits\":{},\"naive\":{},\"mr\":{}}}", bits, stats(&naive), stats(&mr))))
}

fn api_bench_mr_s(st: &mut State, r: &Request) -> Res {
    let bits = get_usize(r, "bits", 32, 2, MAX_BITS)?;
    let reps = get_usize(r, "reps", 50, 1, 100_000)?;
    let s = get_usize(r, "s", 10, 1, 1000)?;
    let mut mr = Vec::new();
    for _ in 0..reps {
        let t = Instant::now();
        std::hint::black_box(prime_tests::miller_rabin_prime_generator(&mut st.lcg, bits, s));
        mr.push(ns(t));
    }
    Ok(Response::json(format!("{{\"s\":{},\"mr\":{}}}", s, stats(&mr))))
}

fn api_bench_keygen(st: &mut State, r: &Request) -> Res {
    let method = get_method(r);
    let bits = get_usize(r, "bits", 10, 3, 2048)?;
    let reps = get_usize(r, "reps", 20, 1, 100_000)?;
    let s = get_usize(r, "s", 10, 1, 1000)?;
    check_bits(method, bits)?;
    let mut times = Vec::new();
    let mut nbits = 0u64;
    for _ in 0..reps {
        let t = Instant::now();
        let k = rsa::key_generator(&mut st.lcg, bits, method, s);
        times.push(ns(t));
        nbits += k.n.bits();
    }
    Ok(Response::json(format!("{{\"bits\":{},\"n_bits\":{},\"time\":{}}}", bits, nbits as f64 / reps as f64, stats(&times))))
}

fn api_bench_crypt(st: &mut State, r: &Request) -> Res {
    let bits = get_usize(r, "bits", 10, 3, 2048)?;
    let reps = get_usize(r, "reps", 20, 1, 10_000)?;
    let inner = get_usize(r, "inner", 20, 1, 10_000)?;
    let s = get_usize(r, "s", 10, 1, 1000)?;
    let (mut enc, mut dec) = (Vec::new(), Vec::new());
    let mut nbits = 0u64;
    let mut ok = true;
    let two = BigUint::from(2u32);
    for _ in 0..reps {
        let k = rsa::key_generator(&mut st.lcg, bits, rsa::PrimeMethod::MillerRabin, s);
        nbits += k.n.bits();
        let m = st.lcg.random(&two, &(&k.n - BigUint::from(1u32))); // vsakič drugo število
        let t = Instant::now();
        let mut c = BigUint::from(0u32);
        for _ in 0..inner { c = std::hint::black_box(math::modular_exponetiation(&m, &k.e, &k.n)); }
        enc.push(ns(t) / inner as f64);
        let t = Instant::now();
        let mut back = BigUint::from(0u32);
        for _ in 0..inner { back = std::hint::black_box(math::modular_exponetiation(&c, &k.d, &k.n)); }
        dec.push(ns(t) / inner as f64);
        if back != m { ok = false; }
    }
    Ok(Response::json(format!(
        "{{\"bits\":{},\"n_bits\":{},\"enc\":{},\"dec\":{},\"ok\":{}}}",
        bits, nbits as f64 / reps as f64, stats(&enc), stats(&dec), ok
    )))
}

// ---------------------------------------------------------------- šifriranje datotek (uporabi obstoječi encrypt_file / decrypt_file prek začasnih datotek)

struct TmpDir(std::path::PathBuf);
impl TmpDir {
    fn new() -> Result<TmpDir, String> {
        let p = std::env::temp_dir().join(format!("ia_rsa_{}_{}", std::process::id(), TMP_COUNTER.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(&p).map_err(|e| e.to_string())?;
        Ok(TmpDir(p))
    }
    fn file(&self, name: &str) -> String { self.0.join(name).to_string_lossy().to_string() }
}
impl Drop for TmpDir {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
}

fn file_response(mode: &str, r: &Request) -> Res {
    let tmp = TmpDir::new()?;
    let filename = r.headers.get("x-filename").map(|s| url_decode(s)).unwrap_or_default();
    let ext: String = std::path::Path::new(&filename).extension().and_then(|e| e.to_str()).unwrap_or("")
        .chars().filter(|c| c.is_ascii_alphanumeric()).take(16).collect();

    let input = if mode == "encrypt" && !ext.is_empty() { tmp.file(&format!("in.{}", ext)) } else { tmp.file("in") };
    std::fs::write(&input, &r.body).map_err(|e| e.to_string())?;

    let key_path = match r.headers.get("x-key") {
        Some(k) if !k.trim().is_empty() => {
            let p = tmp.file("key.txt");
            std::fs::write(&p, url_decode(k)).map_err(|e| e.to_string())?;
            p
        }
        _ => (if mode == "encrypt" { "pubkey.txt" } else { "privkey.txt" }).to_string(),
    };

    let t = Instant::now();
    let (out_name, out_path) = if mode == "encrypt" {
        let out = tmp.file("enc.bin");
        rsa::encrypt_file(&input, &out, &key_path);
        ("enc.bin".to_string(), out)
    } else {
        rsa::decrypt_file(&input, &tmp.file("out"), &key_path);
        let found = std::fs::read_dir(&tmp.0).map_err(|e| e.to_string())?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .find(|n| n == "out" || n.starts_with("out."))
            .ok_or("Dekripcija ni ustvarila izhodne datoteke.")?;
        (found.clone(), tmp.file(&found))
    };
    let ms = ns(t) / 1e6;
    let data = std::fs::read(&out_path).map_err(|e| e.to_string())?;
    Ok(Response {
        status: 200,
        ctype: "application/octet-stream".into(),
        headers: vec![
            ("X-Time-Ms".into(), ms.to_string()),
            ("X-In-Size".into(), r.body.len().to_string()),
            ("X-Out-Size".into(), data.len().to_string()),
            ("X-Out-Name".into(), out_name),
        ],
        body: data,
    })
}

// ---------------------------------------------------------------- statične datoteke

fn static_file(name: &str, embedded: &'static str, ctype: &str) -> Res {
    let body = std::fs::read(format!("web/{}", name)).unwrap_or_else(|_| embedded.as_bytes().to_vec()); // z diska, da lahko urejaš brez ponovnega builda
    Ok(Response { status: 200, ctype: ctype.into(), body, headers: vec![] })
}

fn route(state: &Arc<Mutex<State>>, r: &Request) -> Res {
    match r.path.as_str() {
        "/" | "/index.html" => return static_file("index.html", include_str!("../web/index.html"), "text/html; charset=utf-8"),
        "/style.css" => return static_file("style.css", include_str!("../web/style.css"), "text/css; charset=utf-8"),
        "/charts.js" => return static_file("charts.js", include_str!("../web/charts.js"), "text/javascript; charset=utf-8"),
        "/app.js" => return static_file("app.js", include_str!("../web/app.js"), "text/javascript; charset=utf-8"),
        _ => {}
    }
    if !r.path.starts_with("/api/") {
        // dodatne datoteke iz mape web/ (samo preprosta imena, brez poti)
        let name = r.path.trim_start_matches('/');
        let ok = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-') && !name.contains("..");
        if ok {
            if let Ok(body) = std::fs::read(format!("web/{}", name)) {
                let ctype = match name.rsplit('.').next().unwrap_or("") {
                    "html" => "text/html; charset=utf-8", "css" => "text/css", "js" => "text/javascript", "svg" => "image/svg+xml",
                    "png" => "image/png", "json" => "application/json", _ => "application/octet-stream",
                };
                return Ok(Response { status: 200, ctype: ctype.into(), body, headers: vec![] });
            }
        }
        return Ok(Response::error(404, "Not found"));
    }

    // en zahtevek naenkrat: LCG je skupen, meritve časov pa so tako tudi bolj poštene
    let mut guard = state.lock().unwrap_or_else(|e| e.into_inner());
    let st: &mut State = &mut guard;
    match r.path.as_str() {
        "/api/info" => api_info(st),
        "/api/seed" => api_seed(st, r),
        "/api/random" => api_random(st, r),
        "/api/histogram" => api_histogram(st, r),
        "/api/prime" => api_prime(st, r),
        "/api/test_prime" => api_test_prime(st, r),
        "/api/keygen" => api_keygen(st, r),
        "/api/bench/prime" => api_bench_prime(st, r),
        "/api/bench/mr_s" => api_bench_mr_s(st, r),
        "/api/bench/keygen" => api_bench_keygen(st, r),
        "/api/bench/crypt" => api_bench_crypt(st, r),
        "/api/encrypt" => file_response("encrypt", r),
        "/api/decrypt" => file_response("decrypt", r),
        _ => Ok(Response::error(404, "Unknown endpoint")),
    }
}

// ---------------------------------------------------------------- HTTP

fn read_request(stream: &TcpStream) -> Result<Request, String> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|e| e.to_string())?;
    let mut parts = line.split_whitespace();
    let method = parts.next().ok_or("Prazen zahtevek")?.to_string();
    let target = parts.next().ok_or("Neveljaven zahtevek")?.to_string();

    let mut headers = HashMap::new();
    loop {
        let mut h = String::new();
        let n = reader.read_line(&mut h).map_err(|e| e.to_string())?;
        if n == 0 || h.trim().is_empty() { break; }
        if let Some((k, v)) = h.split_once(':') {
            headers.insert(k.trim().to_lowercase(), v.trim().to_string());
        }
    }

    let len: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    if len > MAX_BODY { return Err("Datoteka je prevelika.".into()); }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body).map_err(|e| e.to_string())?;

    let (path, qs) = target.split_once('?').unwrap_or((target.as_str(), ""));
    let mut query = HashMap::new();
    for kv in qs.split('&').filter(|s| !s.is_empty()) {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        query.insert(url_decode(k), url_decode(v));
    }
    Ok(Request { method, path: path.to_string(), query, headers, body })
}

fn handle(mut stream: TcpStream, state: Arc<Mutex<State>>) {
    let req = match read_request(&stream) {
        Ok(r) => r,
        Err(e) => { let _ = write_response(&mut stream, Response::error(400, &e)); return; }
    };
    let host = req.headers.get("host").cloned().unwrap_or_default();
    if !(host.starts_with("127.0.0.1") || host.starts_with("localhost")) {
        let _ = write_response(&mut stream, Response::error(403, "Forbidden"));
        return;
    }
    let _ = &req.method;

    let result = catch_unwind(AssertUnwindSafe(|| route(&state, &req)));
    let resp = match result {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => Response::error(400, &e),
        Err(p) => {
            let msg = p.downcast_ref::<String>().cloned().or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string())).unwrap_or_else(|| "neznana napaka".into());
            Response::error(500, &format!("Napaka v izračunu: {}", msg))
        }
    };
    let _ = write_response(&mut stream, resp);
}

fn write_response(stream: &mut TcpStream, r: Response) -> std::io::Result<()> {
    let reason = match r.status { 200 => "OK", 400 => "Bad Request", 403 => "Forbidden", 404 => "Not Found", _ => "Internal Server Error" };
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n",
        r.status, reason, r.ctype, r.body.len()
    );
    for (k, v) in &r.headers { head.push_str(&format!("{}: {}\r\n", k, v)); }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    stream.write_all(&r.body)?;
    stream.flush()
}

pub fn run() {
    let (listener, port) = (7878u16..7900)
        .find_map(|p| TcpListener::bind(("127.0.0.1", p)).ok().map(|l| (l, p)))
        .expect("Ne najdem prostega vrat (7878-7899)");
    let url = format!("http://127.0.0.1:{}", port);
    println!("Spletni vmesnik teče na {}  (Ctrl+C za izhod)", url);

    let state = Arc::new(Mutex::new(State { lcg: Lcg::new(0), seed: 0 }));

    if std::env::args().all(|a| a != "--no-browser") {
        let _ = if cfg!(windows) {
            std::process::Command::new("cmd").args(["/C", "start", "", &url]).spawn()
        } else if cfg!(target_os = "macos") {
            std::process::Command::new("open").arg(&url).spawn()
        } else {
            std::process::Command::new("xdg-open").arg(&url).spawn()
        };
    }

    for stream in listener.incoming().flatten() {
        let state = Arc::clone(&state);
        std::thread::spawn(move || handle(stream, state));
    }
}
