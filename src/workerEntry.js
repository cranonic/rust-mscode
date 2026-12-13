// Self-contained Rust JSON-RPC 2.0 Web Worker LSP Engine.
// Must NOT reference outer module imports/closures so it runs directly inside a Blob Worker.

export function rustLspWorkerMain() {
  'use strict';

  const docs = new Map(); // uri -> { uri, text, version }
  const workspaceDocs = new Map(); // uri -> text
  let settings = {
    diagnosticsEnable: true,
    unusedWarn: true,
    unwrapHint: true,
    postfixEnable: true,
    inlayTypeHints: true,
    inlayParamHints: true,
    tabSize: 4,
  };

  function post(msg) {
    self.postMessage(msg);
  }

  function sendNotification(method, params) {
    post({ jsonrpc: '2.0', method, params });
  }

  function sendResult(id, result) {
    post({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message) {
    post({ jsonrpc: '2.0', id, error: { code, message } });
  }

  // ── Line / Position Utilities ────────────────────────────────────────────
  function buildLineOffsets(text) {
    const offsets = [0];
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) offsets.push(i + 1);
    }
    return offsets;
  }

  function offsetToPos(offsets, offset) {
    const clamped = Math.max(0, offset);
    let lo = 0;
    let hi = offsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] <= clamped) lo = mid + 1;
      else hi = mid - 1;
    }
    const line = Math.max(0, hi);
    return { line, character: Math.max(0, clamped - offsets[line]) };
  }

  function posToOffset(offsets, textLength, pos) {
    const line = Math.max(0, Math.min((pos && pos.line) || 0, offsets.length - 1));
    const lineStart = offsets[line];
    const lineEnd = line + 1 < offsets.length ? offsets[line + 1] - 1 : textLength;
    return Math.min(lineStart + Math.max(0, (pos && pos.character) || 0), lineEnd);
  }

  function makeRange(offsets, start, end) {
    return {
      start: offsetToPos(offsets, start),
      end: offsetToPos(offsets, Math.max(start, end)),
    };
  }

  // ── Rust Keywords & Stdlib Metadata ──────────────────────────────────────
  const RUST_KEYWORDS = [
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum',
    'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod',
    'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super',
    'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while', 'union',
  ];

  const RUST_PRIMITIVES = [
    'bool', 'char', 'str', 'i8', 'i16', 'i32', 'i64', 'i128', 'isize',
    'u8', 'u16', 'u32', 'u64', 'u128', 'usize', 'f32', 'f64',
  ];

  const STD_TYPES = {
    Option: {
      doc: 'Represents an optional value: every `Option` is either `Some(T)` or `None`.',
      associated: [
        { label: 'Some', kind: 2, detail: 'const fn Some(value: T) -> Option<T>', insertText: 'Some(${1:value})', doc: 'Wraps a value in `Option::Some`.' },
        { label: 'None', kind: 20, detail: 'const None: Option<T>', insertText: 'None', doc: 'No value.' },
      ],
      members: [
        { label: 'is_some', kind: 2, detail: 'pub const fn is_some(&self) -> bool', insertText: 'is_some()', doc: 'Returns `true` if the option is a `Some` value.' },
        { label: 'is_none', kind: 2, detail: 'pub const fn is_none(&self) -> bool', insertText: 'is_none()', doc: 'Returns `true` if the option is a `None` value.' },
        { label: 'unwrap', kind: 2, detail: 'pub fn unwrap(self) -> T', insertText: 'unwrap()', doc: 'Returns the contained `Some` value, panicking if `None`.' },
        { label: 'expect', kind: 2, detail: 'pub fn expect(self, msg: &str) -> T', insertText: 'expect("${1:msg}")', params: ['msg: &str'], doc: 'Returns the contained `Some` value or panics with `msg`.' },
        { label: 'unwrap_or', kind: 2, detail: 'pub fn unwrap_or(self, default: T) -> T', insertText: 'unwrap_or(${1:default})', params: ['default: T'], doc: 'Returns the contained `Some` value or a provided default.' },
        { label: 'unwrap_or_else', kind: 2, detail: 'pub fn unwrap_or_else<F: FnOnce() -> T>(self, f: F) -> T', insertText: 'unwrap_or_else(|| ${1:default})', params: ['f: F'], doc: 'Computes a default lazily if `None`.' },
        { label: 'unwrap_or_default', kind: 2, detail: 'pub fn unwrap_or_default(self) -> T', insertText: 'unwrap_or_default()', doc: 'Returns `Default::default()` if `None`.' },
        { label: 'map', kind: 2, detail: 'pub fn map<U, F: FnOnce(T) -> U>(self, f: F) -> Option<U>', insertText: 'map(|${1:v}| ${2:v})', params: ['f: F'], doc: 'Maps an `Option<T>` to `Option<U>`.' },
        { label: 'and_then', kind: 2, detail: 'pub fn and_then<U, F: FnOnce(T) -> Option<U>>(self, f: F) -> Option<U>', insertText: 'and_then(|${1:v}| ${2:Some(v)})', params: ['f: F'], doc: 'Calls `f` if the option is `Some` (flatmap).' },
        { label: 'ok_or', kind: 2, detail: 'pub fn ok_or<E>(self, err: E) -> Result<T, E>', insertText: 'ok_or(${1:err})', params: ['err: E'], doc: 'Transforms the `Option<T>` into a `Result<T, E>`.' },
        { label: 'as_ref', kind: 2, detail: 'pub const fn as_ref(&self) -> Option<&T>', insertText: 'as_ref()', doc: 'Converts `&Option<T>` to `Option<&T>`.' },
        { label: 'take', kind: 2, detail: 'pub fn take(&mut self) -> Option<T>', insertText: 'take()', doc: 'Takes the value out of the option, leaving `None` in its place.' },
      ],
    },
    Result: {
      doc: 'A type used for returning and propagating errors: `Ok(T)` or `Err(E)`.',
      associated: [
        { label: 'Ok', kind: 2, detail: 'const fn Ok(value: T) -> Result<T, E>', insertText: 'Ok(${1:value})', doc: 'Contains the success value.' },
        { label: 'Err', kind: 2, detail: 'const fn Err(err: E) -> Result<T, E>', insertText: 'Err(${1:err})', doc: 'Contains the error value.' },
      ],
      members: [
        { label: 'is_ok', kind: 2, detail: 'pub const fn is_ok(&self) -> bool', insertText: 'is_ok()', doc: 'Returns `true` if the result is `Ok`.' },
        { label: 'is_err', kind: 2, detail: 'pub const fn is_err(&self) -> bool', insertText: 'is_err()', doc: 'Returns `true` if the result is `Err`.' },
        { label: 'unwrap', kind: 2, detail: 'pub fn unwrap(self) -> T', insertText: 'unwrap()', doc: 'Returns the contained `Ok` value, panicking on `Err`.' },
        { label: 'expect', kind: 2, detail: 'pub fn expect(self, msg: &str) -> T', insertText: 'expect("${1:msg}")', params: ['msg: &str'], doc: 'Returns the contained `Ok` value or panics with `msg`.' },
        { label: 'unwrap_or', kind: 2, detail: 'pub fn unwrap_or(self, default: T) -> T', insertText: 'unwrap_or(${1:default})', params: ['default: T'], doc: 'Returns the contained `Ok` value or a provided default.' },
        { label: 'map', kind: 2, detail: 'pub fn map<U, F: FnOnce(T) -> U>(self, f: F) -> Result<U, E>', insertText: 'map(|${1:v}| ${2:v})', params: ['f: F'], doc: 'Maps a `Result<T, E>` to `Result<U, E>`.' },
        { label: 'map_err', kind: 2, detail: 'pub fn map_err<F, O: FnOnce(E) -> F>(self, op: O) -> Result<T, F>', insertText: 'map_err(|${1:e}| ${2:e})', params: ['op: O'], doc: 'Maps the `Err` value.' },
        { label: 'and_then', kind: 2, detail: 'pub fn and_then<U, F: FnOnce(T) -> Result<U, E>>(self, op: F) -> Result<U, E>', insertText: 'and_then(|${1:v}| ${2:Ok(v)})', params: ['op: F'], doc: 'Calls `op` if `Ok`.' },
        { label: 'ok', kind: 2, detail: 'pub fn ok(self) -> Option<T>', insertText: 'ok()', doc: 'Converts from `Result<T, E>` to `Option<T>`.' },
        { label: 'err', kind: 2, detail: 'pub fn err(self) -> Option<E>', insertText: 'err()', doc: 'Converts from `Result<T, E>` to `Option<E>`.' },
        { label: 'context', kind: 2, detail: 'fn context<C>(self, context: C) -> Result<T, Error>', insertText: 'context("${1:msg}")', params: ['context: C'], doc: 'Wraps error with contextual message (anyhow pattern).' },
      ],
    },
    Vec: {
      doc: 'A contiguous growable array type with heap-allocated contents.',
      associated: [
        { label: 'new', kind: 2, detail: 'pub const fn new() -> Vec<T>', insertText: 'new()', doc: 'Constructs a new, empty `Vec<T>`.' },
        { label: 'with_capacity', kind: 2, detail: 'pub fn with_capacity(capacity: usize) -> Vec<T>', insertText: 'with_capacity(${1:capacity})', params: ['capacity: usize'], doc: 'Constructs a new empty `Vec<T>` with at least the specified capacity.' },
      ],
      members: [
        { label: 'len', kind: 2, detail: 'pub fn len(&self) -> usize', insertText: 'len()', doc: 'Returns the number of elements in the vector.' },
        { label: 'is_empty', kind: 2, detail: 'pub fn is_empty(&self) -> bool', insertText: 'is_empty()', doc: 'Returns `true` if the vector contains no elements.' },
        { label: 'push', kind: 2, detail: 'pub fn push(&mut self, value: T)', insertText: 'push(${1:value})', params: ['value: T'], doc: 'Appends an element to the back of the collection.' },
        { label: 'pop', kind: 2, detail: 'pub fn pop(&mut self) -> Option<T>', insertText: 'pop()', doc: 'Removes the last element from a vector and returns it.' },
        { label: 'get', kind: 2, detail: 'pub fn get(&self, index: usize) -> Option<&T>', insertText: 'get(${1:index})', params: ['index: usize'], doc: 'Returns a reference to an element without panicking.' },
        { label: 'first', kind: 2, detail: 'pub fn first(&self) -> Option<&T>', insertText: 'first()', doc: 'Returns the first element, or `None` if empty.' },
        { label: 'last', kind: 2, detail: 'pub fn last(&self) -> Option<&T>', insertText: 'last()', doc: 'Returns the last element, or `None` if empty.' },
        { label: 'contains', kind: 2, detail: 'pub fn contains(&self, x: &T) -> bool', insertText: 'contains(&${1:x})', params: ['x: &T'], doc: 'Returns `true` if the slice contains an element matching `x`.' },
        { label: 'iter', kind: 2, detail: 'pub fn iter(&self) -> Iter<\'_, T>', insertText: 'iter()', doc: 'Returns an iterator over `&T`.' },
        { label: 'iter_mut', kind: 2, detail: 'pub fn iter_mut(&mut self) -> IterMut<\'_, T>', insertText: 'iter_mut()', doc: 'Returns an iterator over `&mut T`.' },
        { label: 'into_iter', kind: 2, detail: 'pub fn into_iter(self) -> IntoIter<T>', insertText: 'into_iter()', doc: 'Creates a consuming iterator over owned `T`.' },
        { label: 'sort', kind: 2, detail: 'pub fn sort(&mut self)', insertText: 'sort()', doc: 'Sorts the slice stably.' },
        { label: 'retain', kind: 2, detail: 'pub fn retain<F: FnMut(&T) -> bool>(&mut self, f: F)', insertText: 'retain(|${1:x}| ${2:true})', params: ['f: F'], doc: 'Retains only elements specified by the predicate.' },
        { label: 'clear', kind: 2, detail: 'pub fn clear(&mut self)', insertText: 'clear()', doc: 'Clears the vector, removing all values.' },
        { label: 'extend', kind: 2, detail: 'pub fn extend<I: IntoIterator<Item = T>>(&mut self, iter: I)', insertText: 'extend(${1:iter})', params: ['iter: I'], doc: 'Extends the vector with elements from an iterator.' },
      ],
    },
    String: {
      doc: 'A UTF-8–encoded, growable owned string.',
      associated: [
        { label: 'new', kind: 2, detail: 'pub const fn new() -> String', insertText: 'new()', doc: 'Creates a new empty `String`.' },
        { label: 'from', kind: 2, detail: 'pub fn from(s: &str) -> String', insertText: 'from("${1:text}")', params: ['s: &str'], doc: 'Converts a `&str` into an owned `String`.' },
        { label: 'with_capacity', kind: 2, detail: 'pub fn with_capacity(capacity: usize) -> String', insertText: 'with_capacity(${1:capacity})', params: ['capacity: usize'], doc: 'Creates a new empty `String` with capacity.' },
      ],
      members: [
        { label: 'len', kind: 2, detail: 'pub fn len(&self) -> usize', insertText: 'len()', doc: 'Returns the length of this `String`, in bytes.' },
        { label: 'is_empty', kind: 2, detail: 'pub fn is_empty(&self) -> bool', insertText: 'is_empty()', doc: 'Returns `true` if this `String` has a length of zero.' },
        { label: 'push_str', kind: 2, detail: 'pub fn push_str(&mut self, string: &str)', insertText: 'push_str(${1:s})', params: ['string: &str'], doc: 'Appends a given string slice onto the end of this `String`.' },
        { label: 'push', kind: 2, detail: 'pub fn push(&mut self, ch: char)', insertText: 'push(${1:ch})', params: ['ch: char'], doc: 'Appends the given `char` to the end of this `String`.' },
        { label: 'as_str', kind: 2, detail: 'pub fn as_str(&self) -> &str', insertText: 'as_str()', doc: 'Extracts a string slice containing the entire `String`.' },
        { label: 'trim', kind: 2, detail: 'pub fn trim(&self) -> &str', insertText: 'trim()', doc: 'Returns a string slice with leading and trailing whitespace removed.' },
        { label: 'split', kind: 2, detail: 'pub fn split<P>(&self, pat: P) -> Split<\'_, P>', insertText: 'split(${1:\',\'})', params: ['pat: P'], doc: 'An iterator over substrings separated by pattern.' },
        { label: 'contains', kind: 2, detail: 'pub fn contains<P>(&self, pat: P) -> bool', insertText: 'contains("${1:pat}")', params: ['pat: P'], doc: 'Returns `true` if the given pattern matches a sub-slice.' },
        { label: 'starts_with', kind: 2, detail: 'pub fn starts_with<P>(&self, pat: P) -> bool', insertText: 'starts_with("${1:prefix}")', params: ['pat: P'], doc: 'Returns `true` if the pattern matches a prefix.' },
        { label: 'ends_with', kind: 2, detail: 'pub fn ends_with<P>(&self, pat: P) -> bool', insertText: 'ends_with("${1:suffix}")', params: ['pat: P'], doc: 'Returns `true` if the pattern matches a suffix.' },
        { label: 'replace', kind: 2, detail: 'pub fn replace<P>(&self, from: P, to: &str) -> String', insertText: 'replace("${1:from}", "${2:to}")', params: ['from: P', 'to: &str'], doc: 'Replaces all matches of a pattern with another string.' },
        { label: 'parse', kind: 2, detail: 'pub fn parse<F: FromStr>(&self) -> Result<F, F::Err>', insertText: 'parse::<${1:i32}>()', doc: 'Parses this string slice into another type.' },
        { label: 'chars', kind: 2, detail: 'pub fn chars(&self) -> Chars<\'_>', insertText: 'chars()', doc: 'Returns an iterator over the `char`s of a string slice.' },
        { label: 'lines', kind: 2, detail: 'pub fn lines(&self) -> Lines<\'_>', insertText: 'lines()', doc: 'An iterator over the lines of a string.' },
        { label: 'to_lowercase', kind: 2, detail: 'pub fn to_lowercase(&self) -> String', insertText: 'to_lowercase()', doc: 'Returns the lowercase equivalent as a new `String`.' },
        { label: 'to_uppercase', kind: 2, detail: 'pub fn to_uppercase(&self) -> String', insertText: 'to_uppercase()', doc: 'Returns the uppercase equivalent as a new `String`.' },
      ],
    },
    str: {
      doc: 'A string slice (`&str`), usually seen in borrowed form.',
      members: [], // inherits String slice methods via alias
    },
    HashMap: {
      doc: 'A hash map implemented with quadratic probing and SIMD lookup (`std::collections::HashMap`).',
      associated: [
        { label: 'new', kind: 2, detail: 'pub fn new() -> HashMap<K, V>', insertText: 'new()', doc: 'Creates an empty `HashMap`.' },
        { label: 'with_capacity', kind: 2, detail: 'pub fn with_capacity(capacity: usize) -> HashMap<K, V>', insertText: 'with_capacity(${1:capacity})', params: ['capacity: usize'], doc: 'Creates an empty `HashMap` with at least the specified capacity.' },
      ],
      members: [
        { label: 'insert', kind: 2, detail: 'pub fn insert(&mut self, k: K, v: V) -> Option<V>', insertText: 'insert(${1:key}, ${2:val})', params: ['k: K', 'v: V'], doc: 'Inserts a key-value pair into the map.' },
        { label: 'get', kind: 2, detail: 'pub fn get<Q>(&self, k: &Q) -> Option<&V>', insertText: 'get(&${1:key})', params: ['k: &Q'], doc: 'Returns a reference to the value corresponding to the key.' },
        { label: 'contains_key', kind: 2, detail: 'pub fn contains_key<Q>(&self, k: &Q) -> bool', insertText: 'contains_key(&${1:key})', params: ['k: &Q'], doc: 'Returns `true` if the map contains a value for the specified key.' },
        { label: 'entry', kind: 2, detail: 'pub fn entry(&mut self, key: K) -> Entry<\'_, K, V>', insertText: 'entry(${1:key})', params: ['key: K'], doc: 'Gets the given key\'s corresponding entry for in-place manipulation.' },
        { label: 'remove', kind: 2, detail: 'pub fn remove<Q>(&mut self, k: &Q) -> Option<V>', insertText: 'remove(&${1:key})', params: ['k: &Q'], doc: 'Removes a key from the map, returning the value if present.' },
        { label: 'len', kind: 2, detail: 'pub fn len(&self) -> usize', insertText: 'len()', doc: 'Returns the number of elements in the map.' },
        { label: 'iter', kind: 2, detail: 'pub fn iter(&self) -> Iter<\'_, K, V>', insertText: 'iter()', doc: 'An iterator visiting all key-value pairs in arbitrary order.' },
        { label: 'keys', kind: 2, detail: 'pub fn keys(&self) -> Keys<\'_, K, V>', insertText: 'keys()', doc: 'An iterator visiting all keys.' },
        { label: 'values', kind: 2, detail: 'pub fn values(&self) -> Values<\'_, K, V>', insertText: 'values()', doc: 'An iterator visiting all values.' },
      ],
    },
    Iterator: {
      doc: 'A trait for dealing with iterators (`std::iter::Iterator`).',
      members: [
        { label: 'map', kind: 2, detail: 'fn map<B, F: FnMut(Self::Item) -> B>(self, f: F) -> Map<Self, F>', insertText: 'map(|${1:x}| ${2:x})', params: ['f: F'], doc: 'Takes a closure and creates an iterator which calls that closure on each element.' },
        { label: 'filter', kind: 2, detail: 'fn filter<P: FnMut(&Self::Item) -> bool>(self, predicate: P) -> Filter<Self, P>', insertText: 'filter(|${1:x}| ${2:true})', params: ['predicate: P'], doc: 'Creates an iterator which uses a closure to determine if an element should be yielded.' },
        { label: 'filter_map', kind: 2, detail: 'fn filter_map<B, F>(self, f: F) -> FilterMap<Self, F>', insertText: 'filter_map(|${1:x}| ${2:Some(x)})', params: ['f: F'], doc: 'Creates an iterator that both filters and maps.' },
        { label: 'collect', kind: 2, detail: 'fn collect<B: FromIterator<Self::Item>>(self) -> B', insertText: 'collect::<Vec<_>>()', doc: 'Transforms an iterator into a collection.' },
        { label: 'fold', kind: 2, detail: 'fn fold<B, F: FnMut(B, Self::Item) -> B>(self, init: B, f: F) -> B', insertText: 'fold(${1:init}, |${2:acc}, ${3:x}| ${4:acc})', params: ['init: B', 'f: F'], doc: 'Folds every element into an accumulator.' },
        { label: 'enumerate', kind: 2, detail: 'fn enumerate(self) -> Enumerate<Self>', insertText: 'enumerate()', doc: 'Yields pairs `(i, val)` with the current index.' },
        { label: 'find', kind: 2, detail: 'fn find<P>(&mut self, predicate: P) -> Option<Self::Item>', insertText: 'find(|${1:x}| ${2:true})', params: ['predicate: P'], doc: 'Searches for an element that satisfies a predicate.' },
        { label: 'any', kind: 2, detail: 'fn any<F>(&mut self, f: F) -> bool', insertText: 'any(|${1:x}| ${2:true})', params: ['f: F'], doc: 'Tests if any element matches a predicate.' },
        { label: 'all', kind: 2, detail: 'fn all<F>(&mut self, f: F) -> bool', insertText: 'all(|${1:x}| ${2:true})', params: ['f: F'], doc: 'Tests if every element matches a predicate.' },
        { label: 'take', kind: 2, detail: 'fn take(self, n: usize) -> Take<Self>', insertText: 'take(${1:n})', params: ['n: usize'], doc: 'Creates an iterator that yields the first `n` elements.' },
        { label: 'skip', kind: 2, detail: 'fn skip(self, n: usize) -> Skip<Self>', insertText: 'skip(${1:n})', params: ['n: usize'], doc: 'Creates an iterator that skips the first `n` elements.' },
        { label: 'zip', kind: 2, detail: 'fn zip<U: IntoIterator>(self, other: U) -> Zip<Self, U::IntoIter>', insertText: 'zip(${1:other})', params: ['other: U'], doc: 'Zips up two iterators into a single iterator of pairs.' },
        { label: 'count', kind: 2, detail: 'fn count(self) -> usize', insertText: 'count()', doc: 'Consumes the iterator, counting the number of iterations.' },
        { label: 'sum', kind: 2, detail: 'fn sum<S: Sum<Self::Item>>(self) -> S', insertText: 'sum()', doc: 'Sums the elements of an iterator.' },
      ],
    },
    Box: {
      doc: 'A pointer type that uniquely owns a heap allocation of type `T`.',
      associated: [
        { label: 'new', kind: 2, detail: 'pub fn new(x: T) -> Box<T>', insertText: 'new(${1:val})', params: ['x: T'], doc: 'Allocates memory on the heap and places `x` into it.' },
      ],
      members: [],
    },
    Arc: {
      doc: 'A thread-safe reference-counting pointer (`std::sync::Arc`).',
      associated: [
        { label: 'new', kind: 2, detail: 'pub fn new(data: T) -> Arc<T>', insertText: 'new(${1:data})', params: ['data: T'], doc: 'Constructs a new `Arc<T>`.' },
        { label: 'clone', kind: 2, detail: 'pub fn clone(this: &Arc<T>) -> Arc<T>', insertText: 'clone(&${1:arc})', params: ['this: &Arc<T>'], doc: 'Increments the strong reference count.' },
      ],
      members: [
        { label: 'clone', kind: 2, detail: 'fn clone(&self) -> Arc<T>', insertText: 'clone()', doc: 'Returns a clone of the `Arc` pointer.' },
      ],
    },
  };
  STD_TYPES.str.members = STD_TYPES.String.members.filter((m) =>
    ['len', 'is_empty', 'trim', 'split', 'contains', 'starts_with', 'ends_with', 'replace', 'parse', 'chars', 'lines', 'to_lowercase', 'to_uppercase'].includes(m.label),
  );

  const UNIVERSAL_METHODS = [
    { label: 'clone', kind: 2, detail: 'fn clone(&self) -> Self', insertText: 'clone()', doc: 'Returns a copy of the value (`Clone` trait).' },
    { label: 'to_string', kind: 2, detail: 'fn to_string(&self) -> String', insertText: 'to_string()', doc: 'Converts the value to a `String` (`ToString` trait).' },
    { label: 'to_owned', kind: 2, detail: 'fn to_owned(&self) -> Self::Owned', insertText: 'to_owned()', doc: 'Creates owned data from borrowed data (`ToOwned`).' },
    { label: 'into', kind: 2, detail: 'fn into<T>(self) -> T', insertText: 'into()', doc: 'Converts this type into the target type (`Into<T>`).' },
    { label: 'as_ref', kind: 2, detail: 'fn as_ref<T: ?Sized>(&self) -> &T', insertText: 'as_ref()', doc: 'Converts this type into a shared reference (`AsRef<T>`).' },
  ];

  const MACROS = [
    { label: 'println!', kind: 15, detail: 'macro_rules! println', insertText: 'println!("${1:{}}", ${2:arg});', doc: 'Prints to the standard output, with a newline.' },
    { label: 'eprintln!', kind: 15, detail: 'macro_rules! eprintln', insertText: 'eprintln!("${1:{}}", ${2:arg});', doc: 'Prints to the standard error, with a newline.' },
    { label: 'print!', kind: 15, detail: 'macro_rules! print', insertText: 'print!("${1:{}}");', doc: 'Prints to the standard output.' },
    { label: 'format!', kind: 15, detail: 'macro_rules! format', insertText: 'format!("${1:{}}", ${2:arg})', doc: 'Creates a `String` using interpolation of runtime expressions.' },
    { label: 'vec!', kind: 15, detail: 'macro_rules! vec', insertText: 'vec![${1}]', doc: 'Creates a `Vec` containing the arguments.' },
    { label: 'dbg!', kind: 15, detail: 'macro_rules! dbg', insertText: 'dbg!(${1:expr})', doc: 'Prints and returns the value of a given expression for quick debugging.' },
    { label: 'matches!', kind: 15, detail: 'macro_rules! matches', insertText: 'matches!(${1:expr}, ${2:pat})', doc: 'Returns whether the given expression matches any of the given patterns.' },
    { label: 'assert!', kind: 15, detail: 'macro_rules! assert', insertText: 'assert!(${1:cond});', doc: 'Asserts that a boolean expression is `true` at runtime.' },
    { label: 'assert_eq!', kind: 15, detail: 'macro_rules! assert_eq', insertText: 'assert_eq!(${1:left}, ${2:right});', doc: 'Asserts that two expressions are equal to each other.' },
    { label: 'assert_ne!', kind: 15, detail: 'macro_rules! assert_ne', insertText: 'assert_ne!(${1:left}, ${2:right});', doc: 'Asserts that two expressions are not equal to each other.' },
    { label: 'panic!', kind: 15, detail: 'macro_rules! panic', insertText: 'panic!("${1:msg}");', doc: 'Panics the current thread with a message.' },
    { label: 'todo!', kind: 15, detail: 'macro_rules! todo', insertText: 'todo!("${1:implement}")', doc: 'Indicates unfinished code by panicking with "not yet implemented".' },
    { label: 'unimplemented!', kind: 15, detail: 'macro_rules! unimplemented', insertText: 'unimplemented!()', doc: 'Indicates unimplemented code.' },
    { label: 'unreachable!', kind: 15, detail: 'macro_rules! unreachable', insertText: 'unreachable!()', doc: 'Indicates unreachable code.' },
    { label: 'include_str!', kind: 15, detail: 'macro_rules! include_str', insertText: 'include_str!("${1:path}")', doc: 'Includes a UTF-8 encoded file as a string.' },
    { label: 'cfg!', kind: 15, detail: 'macro_rules! cfg', insertText: 'cfg!(${1:target_os = "linux"})', doc: 'Evaluates boolean combinations of configuration flags at compile-time.' },
  ];

  const STD_PATHS = {
    'std': ['collections', 'fs', 'io', 'path', 'sync', 'thread', 'time', 'env', 'fmt', 'error', 'iter', 'ops', 'cmp', 'mem', 'net', 'process'],
    'std::collections': ['HashMap', 'HashSet', 'BTreeMap', 'BTreeSet', 'VecDeque', 'LinkedList', 'BinaryHeap'],
    'std::sync': ['Arc', 'Mutex', 'RwLock', 'OnceLock', 'atomic', 'mpsc'],
    'std::io': ['Read', 'Write', 'BufRead', 'BufReader', 'BufWriter', 'Result', 'Error', 'ErrorKind', 'stdin', 'stdout'],
    'std::fs': ['File', 'read_to_string', 'read', 'write', 'create_dir_all', 'read_dir', 'metadata', 'OpenOptions'],
    'std::path': ['Path', 'PathBuf'],
    'std::fmt': ['Display', 'Debug', 'Formatter', 'Result'],
    'std::thread': ['spawn', 'sleep', 'JoinHandle', 'current'],
    'std::time': ['Duration', 'Instant', 'SystemTime'],
    'std::env': ['args', 'var', 'set_var', 'current_dir'],
  };

  const COMMON_DERIVES = ['Debug', 'Clone', 'Copy', 'PartialEq', 'Eq', 'PartialOrd', 'Ord', 'Hash', 'Default', 'Serialize', 'Deserialize'];

  // ── Lexer ────────────────────────────────────────────────────────────────
  // Token types: kw, ident, number, string, char, lifetime, comment, op, punct, macro
  function lexRust(text) {
    const tokens = [];
    const errors = [];
    const n = text.length;
    const kwSet = new Set(RUST_KEYWORDS);
    let i = 0;

    while (i < n) {
      const ch = text[i];

      // Whitespace
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        i++;
        continue;
      }

      // Line comment //
      if (ch === '/' && text[i + 1] === '/') {
        const start = i;
        i += 2;
        while (i < n && text[i] !== '\n') i++;
        tokens.push({ type: 'comment', text: text.slice(start, i), start, end: i, isDoc: text[start + 2] === '/' || text[start + 2] === '!' });
        continue;
      }

      // Nested block comment /* ... */
      if (ch === '/' && text[i + 1] === '*') {
        const start = i;
        i += 2;
        let depth = 1;
        while (i < n && depth > 0) {
          if (text[i] === '/' && text[i + 1] === '*') {
            depth++;
            i += 2;
          } else if (text[i] === '*' && text[i + 1] === '/') {
            depth--;
            i += 2;
          } else {
            i++;
          }
        }
        if (depth > 0) {
          errors.push({ code: 'rust-unclosed-comment', start, end: Math.min(start + 2, n), message: 'Unterminated block comment `/* ... */`.' });
        }
        tokens.push({ type: 'comment', text: text.slice(start, i), start, end: i });
        continue;
      }

      // Raw string literal r"..." / r#"..."# / br#"..."#
      if ((ch === 'r' || (ch === 'b' && text[i + 1] === 'r')) && (text[i + (ch === 'b' ? 2 : 1)] === '"' || text[i + (ch === 'b' ? 2 : 1)] === '#')) {
        const start = i;
        if (ch === 'b') i++;
        i++; // skip 'r'
        let hashes = 0;
        while (i < n && text[i] === '#') {
          hashes++;
          i++;
        }
        if (text[i] === '"') {
          i++;
          let closed = false;
          while (i < n) {
            if (text[i] === '"') {
              let k = 0;
              while (k < hashes && text[i + 1 + k] === '#') k++;
              if (k === hashes) {
                i += 1 + hashes;
                closed = true;
                break;
              }
            }
            i++;
          }
          if (!closed) {
            errors.push({ code: 'rust-unclosed-string', start, end: Math.min(start + 3 + hashes, n), message: 'Unterminated raw string literal.' });
          }
          tokens.push({ type: 'string', text: text.slice(start, i), start, end: i });
          continue;
        }
        i = start; // fallthrough
      }

      // Byte string b"..." or regular string "..."
      if (ch === '"' || (ch === 'b' && text[i + 1] === '"')) {
        const start = i;
        if (ch === 'b') i++;
        i++;
        let closed = false;
        while (i < n) {
          if (text[i] === '\\') {
            i += 2;
            continue;
          }
          if (text[i] === '"') {
            i++;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) {
          errors.push({ code: 'rust-unclosed-string', start, end: Math.min(start + 1, n), message: 'Unterminated string literal.' });
        }
        tokens.push({ type: 'string', text: text.slice(start, i), start, end: i });
        continue;
      }

      // Lifetime `'a` / `'static` vs char literal `'x'` / `'\n'`
      if (ch === '\'') {
        const start = i;
        if (text[i + 1] === '\\') {
          i += 2;
          while (i < n && text[i] !== '\'' && text[i] !== '\n') i++;
          if (text[i] === '\'') i++;
          else errors.push({ code: 'rust-unclosed-char', start, end: Math.min(start + 2, n), message: 'Unterminated character literal.' });
          tokens.push({ type: 'char', text: text.slice(start, i), start, end: i });
          continue;
        }
        // Check if closing ' appears after 1 char
        if (i + 2 < n && text[i + 2] === '\'' && text[i + 1] !== '\n') {
          i += 3;
          tokens.push({ type: 'char', text: text.slice(start, i), start, end: i });
          continue;
        }
        // Lifetime or label `'ident`
        if (i + 1 < n && /[A-Za-z_]/.test(text[i + 1])) {
          i += 2;
          while (i < n && /[A-Za-z0-9_]/.test(text[i])) i++;
          tokens.push({ type: 'lifetime', text: text.slice(start, i), start, end: i });
          continue;
        }
        i++;
        tokens.push({ type: 'punct', text: '\'', start, end: i });
        continue;
      }

      // Numbers (hex, bin, oct, float, int with type suffix like 42u32 / 1_000_i64)
      if (/[0-9]/.test(ch)) {
        const start = i;
        if (ch === '0' && /[xXbBoO]/.test(text[i + 1] || '')) {
          i += 2;
          while (i < n && /[0-9A-Fa-f_]/.test(text[i])) i++;
        } else {
          while (i < n && /[0-9_]/.test(text[i])) i++;
          if (text[i] === '.' && /[0-9]/.test(text[i + 1] || '')) {
            i++;
            while (i < n && /[0-9_]/.test(text[i])) i++;
          }
          if (text[i] === 'e' || text[i] === 'E') {
            i++;
            if (text[i] === '+' || text[i] === '-') i++;
            while (i < n && /[0-9_]/.test(text[i])) i++;
          }
        }
        if (/[iu][0-9]|f[36]|isize|usize/.test(text.slice(i, i + 5))) {
          while (i < n && /[A-Za-z0-9]/.test(text[i])) i++;
        }
        tokens.push({ type: 'number', text: text.slice(start, i), start, end: i });
        continue;
      }

      // Identifiers & keywords & macro calls (`name!`)
      if (/[A-Za-z_]/.test(ch) || (ch === 'r' && text[i + 1] === '#' && /[A-Za-z_]/.test(text[i + 2] || ''))) {
        const start = i;
        if (ch === 'r' && text[i + 1] === '#') i += 2;
        while (i < n && /[A-Za-z0-9_]/.test(text[i])) i++;
        const word = text.slice(start, i);
        // Check trailing ! for macro invocation (only if not !=)
        if (text[i] === '!' && text[i + 1] !== '=') {
          i++;
          tokens.push({ type: 'macro', text: text.slice(start, i), name: word, start, end: i });
        } else if (kwSet.has(word)) {
          tokens.push({ type: 'kw', text: word, start, end: i });
        } else {
          tokens.push({ type: 'ident', text: word, start, end: i });
        }
        continue;
      }

      // Multi-char operators & punctuation
      const two = text.slice(i, i + 2);
      const three = text.slice(i, i + 3);
      if (three === '..=' || three === '<<=' || three === '>>=' || three === '...') {
        tokens.push({ type: 'op', text: three, start: i, end: i + 3 });
        i += 3;
        continue;
      }
      if (
        two === '::' || two === '->' || two === '=>' || two === '==' || two === '!=' ||
        two === '<=' || two === '>=' || two === '&&' || two === '||' || two === '..' ||
        two === '+=' || two === '-=' || two === '*=' || two === '/=' || two === '%=' ||
        two === '<<' || two === '>>' || two === '&=' || two === '|=' || two === '^='
      ) {
        tokens.push({ type: two === '::' ? 'punct' : 'op', text: two, start: i, end: i + 2 });
        i += 2;
        continue;
      }

      if ('{}()[];:,.@#?$'.includes(ch)) {
        tokens.push({ type: 'punct', text: ch, start: i, end: i + 1 });
        i++;
        continue;
      }

      tokens.push({ type: 'op', text: ch, start: i, end: i + 1 });
      i++;
    }

    return { tokens, errors };
  }

  // ── Type Inference Helper ────────────────────────────────────────────────
  function inferTypeFromExpr(rhsText) {
    const t = rhsText.trim().replace(/;$/, '').trim();
    if (!t) return null;
    if (/^".*"$/.test(t) || /^r#*"/.test(t)) return '&str';
    if (/^String::/.test(t) || /\.to_string\(\)$/.test(t) || /\.to_owned\(\)$/.test(t) || /^format!\(/.test(t)) return 'String';
    if (/^vec!\[/.test(t) || /^Vec::/.test(t) || /\.collect::<Vec/.test(t) || /\.to_vec\(\)$/.test(t)) return 'Vec';
    if (/^HashMap::/.test(t)) return 'HashMap';
    if (/^Arc::/.test(t)) return 'Arc';
    if (/^Box::/.test(t)) return 'Box';
    if (/^Some\(/.test(t) || t === 'None' || /\.(first|last|pop|get|find)\(/.test(t)) return 'Option';
    if (/^Ok\(/.test(t) || /^Err\(/.test(t) || /\.parse(?:::<[^>]+>)?\(\)/.test(t)) return 'Result';
    if (/^(true|false)$/.test(t)) return 'bool';
    if (/^'.*'$/.test(t)) return 'char';
    if (/^-?[0-9_]+\.[0-9_]+(?:f32|f64)?$/.test(t)) return t.endsWith('f32') ? 'f32' : 'f64';
    if (/^-?[0-9_]+(u8|u16|u32|u64|usize|i8|i16|i32|i64|isize)?$/.test(t)) {
      const m = t.match(/(u8|u16|u32|u64|usize|i8|i16|i32|i64|isize)$/);
      return m ? m[1] : 'i32';
    }
    const ctorMatch = t.match(/^([A-Z][A-Za-z0-9_]*)(?:::[a-z_][A-Za-z0-9_]*\(| *\{)/);
    if (ctorMatch) return ctorMatch[1];
    return null;
  }

  function normalizeBaseType(typeStr) {
    if (!typeStr) return null;
    const cleaned = typeStr.replace(/^&(mut\s+)?/, '').replace(/<.*>$/, '').trim();
    return cleaned || null;
  }

  // ── Document Analyzer ────────────────────────────────────────────────────
  function analyzeDocument(uri, text) {
    const offsets = buildLineOffsets(text);
    const { tokens, errors: lexErrors } = lexRust(text);
    const codeTokens = tokens.filter((t) => t.type !== 'comment');

    const diagnostics = [];
    const symbols = []; // { name, kind, detail, doc, start, end, selStart, selEnd, params, returnType, fields, methods }
    const outlineTree = [];
    const uses = []; // { pathText, importedName, start, end, line }
    const bindings = []; // { name, isMut, type, start, end, scopeStart, scopeEnd, rhsStart, rhsEnd, reassigned, isParam }
    const callSites = []; // { calleeName, openParenTokenIdx, argRanges: [{start, end}] }
    const unwrapLocations = []; // { start, end }
    const missingSemiLocations = []; // { insertOffset, line }
    const foldingRanges = [];

    // 1. Delimiter matching & brace scope map
    const braceMatch = new Map(); // openIdx -> closeIdx
    const stack = [];
    const matching = { '{': '}', '(': ')', '[': ']' };
    const openers = { '}': '{', ')': '(', ']': '[' };

    for (let idx = 0; idx < codeTokens.length; idx++) {
      const tk = codeTokens[idx];
      if (tk.type === 'punct' && (tk.text === '{' || tk.text === '(' || tk.text === '[')) {
        stack.push({ tk, idx });
      } else if (tk.type === 'punct' && (tk.text === '}' || tk.text === ')' || tk.text === ']')) {
        if (!stack.length || matching[stack[stack.length - 1].tk.text] !== tk.text) {
          diagnostics.push({
            range: makeRange(offsets, tk.start, tk.end),
            severity: 1,
            code: 'rust-unmatched-delimiter',
            source: 'rust',
            message: `Unexpected closing \`${tk.text}\`.`,
          });
        } else {
          const open = stack.pop();
          braceMatch.set(open.idx, idx);
          if (tk.text === '}') {
            const startLine = offsetToPos(offsets, open.tk.start).line;
            const endLine = offsetToPos(offsets, tk.end).line;
            if (endLine > startLine) {
              foldingRanges.push({ startLine, endLine, kind: 'region' });
            }
          }
        }
      }
    }
    while (stack.length) {
      const unclosed = stack.pop().tk;
      diagnostics.push({
        range: makeRange(offsets, unclosed.start, unclosed.end),
        severity: 1,
        code: 'rust-unclosed-delimiter',
        source: 'rust',
        message: `Unclosed \`${unclosed.text}\` — expected matching \`${matching[unclosed.text]}\`.`,
      });
    }

    for (const le of lexErrors) {
      diagnostics.push({
        range: makeRange(offsets, le.start, le.end),
        severity: 1,
        code: le.code,
        source: 'rust',
        message: le.message,
      });
    }

    // Helper: get preceding doc comments for a token offset
    function getDocBefore(offset) {
      const linesBefore = text.slice(0, offset).split('\n');
      const collected = [];
      for (let li = linesBefore.length - 2; li >= 0; li--) {
        const trimmed = linesBefore[li].trim();
        if (trimmed.startsWith('///')) {
          collected.unshift(trimmed.slice(3).trim());
        } else if (trimmed.startsWith('#[')) {
          continue;
        } else if (trimmed === '') {
          if (collected.length) break;
        } else {
          break;
        }
      }
      return collected.join('\n');
    }

    // Helper: parse parameter list inside (...)
    function parseFnParams(openIdx, closeIdx) {
      const params = [];
      let depth = 0;
      let segStart = openIdx + 1;
      for (let k = openIdx + 1; k <= closeIdx; k++) {
        const tk = codeTokens[k];
        if (k === closeIdx || (depth === 0 && tk.type === 'punct' && tk.text === ',')) {
          const slice = codeTokens.slice(segStart, k);
          if (slice.length) {
            const raw = text.slice(slice[0].start, slice[slice.length - 1].end).trim();
            // Skip `&self`, `&mut self`, `self`
            if (/^(&\s*(mut\s+)?)?self$/.test(raw)) {
              params.push({ name: 'self', type: 'Self', raw, start: slice[0].start, end: slice[slice.length - 1].end, isSelf: true });
            } else {
              const colonPos = slice.findIndex((s) => s.type === 'punct' && s.text === ':');
              const nameTk = colonPos > 0 ? slice[colonPos - 1] : slice[0];
              const typeStr = colonPos >= 0 && colonPos + 1 < slice.length
                ? text.slice(slice[colonPos + 1].start, slice[slice.length - 1].end).trim()
                : '';
              params.push({
                name: nameTk.text,
                type: typeStr || null,
                raw,
                start: nameTk.start,
                end: nameTk.end,
                isMut: slice[0].type === 'kw' && slice[0].text === 'mut',
                isSelf: false,
              });
            }
          }
          segStart = k + 1;
        } else if (tk.type === 'punct' && (tk.text === '(' || tk.text === '<' || tk.text === '[')) {
          depth++;
        } else if (tk.type === 'punct' && (tk.text === ')' || tk.text === '>' || tk.text === ']')) {
          depth = Math.max(0, depth - 1);
        }
      }
      return params;
    }

    // Helper: parse struct fields or enum variants inside { ... }
    function parseBodyMembers(openIdx, closeIdx, kindName) {
      const members = [];
      let i = openIdx + 1;
      while (i < closeIdx) {
        let tk = codeTokens[i];
        // Skip attributes `#[...]`
        if (tk.type === 'punct' && tk.text === '#' && codeTokens[i + 1]?.text === '[') {
          let j = i + 2;
          let d = 1;
          while (j < closeIdx && d > 0) {
            if (codeTokens[j].text === '[') d++;
            else if (codeTokens[j].text === ']') d--;
            j++;
          }
          i = j;
          continue;
        }
        if (tk.type === 'kw' && tk.text === 'pub') {
          i++;
          if (codeTokens[i]?.text === '(') {
            const c = braceMatch.get(i);
            if (c != null) i = c + 1;
          }
          continue;
        }
        if (tk.type === 'ident') {
          const nameTk = tk;
          let j = i + 1;
          let detail = '';
          if (kindName === 'struct' && codeTokens[j]?.text === ':') {
            j++;
            const tStart = codeTokens[j]?.start;
            let d = 0;
            while (j < closeIdx) {
              const t = codeTokens[j];
              if (d === 0 && t.text === ',') break;
              if ('(<['.includes(t.text)) d++;
              else if (')>]'.includes(t.text)) d = Math.max(0, d - 1);
              j++;
            }
            const tEnd = codeTokens[j - 1]?.end;
            detail = tStart != null && tEnd != null ? text.slice(tStart, tEnd).trim() : '';
          } else if (kindName === 'enum') {
            let d = 0;
            const sStart = codeTokens[j]?.start;
            while (j < closeIdx) {
              const t = codeTokens[j];
              if (d === 0 && t.text === ',') break;
              if ('({['.includes(t.text)) d++;
              else if (')}]'.includes(t.text)) d = Math.max(0, d - 1);
              j++;
            }
            const sEnd = codeTokens[j - 1]?.end;
            detail = sStart != null && sEnd != null && j > i + 1 ? text.slice(sStart, sEnd).trim() : '';
          }
          members.push({
            name: nameTk.text,
            detail,
            kind: kindName === 'struct' ? 8 : 22,
            start: nameTk.start,
            end: nameTk.end,
          });
          i = j + 1;
          continue;
        }
        i++;
      }
      return members;
    }

    // 2. Parse top-level & nested declarations: use, mod, struct, enum, trait, impl, fn, const, static, type, macro_rules!
    function scanBlock(startIdx, endIdx, parentTree, currentTypeContext) {
      let i = startIdx;
      while (i < endIdx) {
        const tk = codeTokens[i];

        // Skip attributes `#[...]` or `#![...]`
        if (tk.type === 'punct' && tk.text === '#') {
          let j = i + 1;
          if (codeTokens[j]?.text === '!') j++;
          if (codeTokens[j]?.text === '[') {
            const c = braceMatch.get(j);
            if (c != null) {
              i = c + 1;
              continue;
            }
          }
        }

        // Skip pub / async / unsafe / const / extern qualifiers to inspect main keyword
        if (tk.type === 'kw' && (tk.text === 'pub' || tk.text === 'async' || tk.text === 'unsafe')) {
          if (tk.text === 'pub' && codeTokens[i + 1]?.text === '(') {
            const c = braceMatch.get(i + 1);
            if (c != null) {
              i = c + 1;
              continue;
            }
          }
          i++;
          continue;
        }

        // `use ...;`
        if (tk.type === 'kw' && tk.text === 'use') {
          let j = i + 1;
          while (j < endIdx && codeTokens[j].text !== ';') j++;
          const semiTk = codeTokens[j];
          const stmtEnd = semiTk ? semiTk.end : codeTokens[Math.min(j - 1, endIdx - 1)]?.end || tk.end;
          const useSlice = codeTokens.slice(i + 1, j);
          const rawUse = text.slice(tk.start, stmtEnd);
          // Collect leaf imported names
          let hasBraces = false;
          for (let u = 0; u < useSlice.length; u++) {
            const ut = useSlice[u];
            if (ut.text === '{') hasBraces = true;
            if (ut.type === 'ident') {
              const next = useSlice[u + 1];
              if (next?.text === '::') continue; // intermediate path segment
              if (useSlice[u - 1]?.text === 'as') {
                uses.push({ name: ut.text, path: rawUse, start: ut.start, end: ut.end });
                continue;
              }
              if (next?.text === 'as') continue; // shadowed by alias
              if (next?.text === ',' || next?.text === '}' || u === useSlice.length - 1 || !hasBraces) {
                if (ut.text !== '*') {
                  uses.push({ name: ut.text, path: rawUse, start: ut.start, end: ut.end });
                }
              }
            }
          }
          if (!semiTk || semiTk.text !== ';') {
            missingSemiLocations.push({
              insertOffset: codeTokens[Math.min(j - 1, endIdx - 1)]?.end || tk.end,
              start: tk.start,
              end: stmtEnd,
              message: 'Expected `;` after `use` declaration.',
            });
          }
          i = j + 1;
          continue;
        }

        // `struct Name` / `enum Name` / `trait Name` / `mod Name`
        if (tk.type === 'kw' && (tk.text === 'struct' || tk.text === 'enum' || tk.text === 'trait' || tk.text === 'mod')) {
          const nameTk = codeTokens[i + 1];
          if (nameTk && nameTk.type === 'ident') {
            let j = i + 2;
            while (j < endIdx && codeTokens[j].text !== '{' && codeTokens[j].text !== ';') j++;
            const bodyTk = codeTokens[j];
            const closeIdx = bodyTk?.text === '{' ? braceMatch.get(j) : null;
            const symEnd = closeIdx != null ? codeTokens[closeIdx].end : (bodyTk?.end || nameTk.end);
            const doc = getDocBefore(tk.start);
            const lspKind = tk.text === 'struct' ? 23 : tk.text === 'enum' ? 10 : tk.text === 'trait' ? 11 : 2;
            const childrenTree = [];
            let members = [];

            if ((tk.text === 'struct' || tk.text === 'enum') && closeIdx != null) {
              members = parseBodyMembers(j, closeIdx, tk.text);
              for (const m of members) {
                childrenTree.push({
                  name: m.name,
                  detail: m.detail,
                  kind: m.kind,
                  range: makeRange(offsets, m.start, m.end),
                  selectionRange: makeRange(offsets, m.start, m.end),
                });
              }
            } else if ((tk.text === 'trait' || tk.text === 'mod') && closeIdx != null) {
              scanBlock(j + 1, closeIdx, childrenTree, tk.text === 'trait' ? nameTk.text : currentTypeContext);
            }

            const sym = {
              name: nameTk.text,
              declKind: tk.text,
              kind: lspKind,
              detail: `${tk.text} ${nameTk.text}`,
              doc,
              start: tk.start,
              end: symEnd,
              selStart: nameTk.start,
              selEnd: nameTk.end,
              members,
              methods: [],
            };
            symbols.push(sym);
            parentTree.push({
              name: nameTk.text,
              detail: sym.detail,
              kind: lspKind,
              range: makeRange(offsets, tk.start, symEnd),
              selectionRange: makeRange(offsets, nameTk.start, nameTk.end),
              children: childrenTree,
            });
            i = closeIdx != null ? closeIdx + 1 : j + 1;
            continue;
          }
        }

        // `impl [Trait for] Type { ... }`
        if (tk.type === 'kw' && tk.text === 'impl') {
          let j = i + 1;
          while (j < endIdx && codeTokens[j].text !== '{') j++;
          if (codeTokens[j]?.text === '{') {
            const closeIdx = braceMatch.get(j);
            const headerSlice = codeTokens.slice(i + 1, j);
            const forIdx = headerSlice.findIndex((t) => t.type === 'kw' && t.text === 'for');
            const targetNameTk = forIdx >= 0 ? headerSlice[forIdx + 1] : headerSlice.find((t) => t.type === 'ident');
            const targetName = targetNameTk?.text || 'Self';
            const headerLabel = text.slice(tk.start, codeTokens[j].start).trim();
            const childrenTree = [];
            if (closeIdx != null) {
              scanBlock(j + 1, closeIdx, childrenTree, targetName);
            }
            parentTree.push({
              name: headerLabel,
              detail: 'impl',
              kind: 5,
              range: makeRange(offsets, tk.start, closeIdx != null ? codeTokens[closeIdx].end : codeTokens[j].end),
              selectionRange: makeRange(offsets, tk.start, codeTokens[j].start),
              children: childrenTree,
            });
            i = closeIdx != null ? closeIdx + 1 : j + 1;
            continue;
          }
        }

        // `fn name(...) [-> Ret] { ... }`
        if (tk.type === 'kw' && tk.text === 'fn') {
          const nameTk = codeTokens[i + 1];
          if (nameTk && nameTk.type === 'ident') {
            let j = i + 2;
            // Skip generics `<...>`
            if (codeTokens[j]?.text === '<') {
              let gd = 1;
              j++;
              while (j < endIdx && gd > 0) {
                if (codeTokens[j].text === '<') gd++;
                else if (codeTokens[j].text === '>') gd--;
                j++;
              }
            }
            const openParenIdx = j;
            const closeParenIdx = codeTokens[openParenIdx]?.text === '(' ? braceMatch.get(openParenIdx) : null;
            const params = closeParenIdx != null ? parseFnParams(openParenIdx, closeParenIdx) : [];
            let k = closeParenIdx != null ? closeParenIdx + 1 : j;
            let returnType = null;
            if (codeTokens[k]?.text === '->') {
              k++;
              const retStart = codeTokens[k]?.start;
              while (k < endIdx && codeTokens[k].text !== '{' && codeTokens[k].text !== ';' && codeTokens[k].text !== 'where') {
                k++;
              }
              const retEnd = codeTokens[k - 1]?.end;
              if (retStart != null && retEnd != null) {
                returnType = text.slice(retStart, retEnd).trim();
              }
            }
            while (k < endIdx && codeTokens[k].text !== '{' && codeTokens[k].text !== ';') k++;
            const bodyOpenIdx = codeTokens[k]?.text === '{' ? k : null;
            const bodyCloseIdx = bodyOpenIdx != null ? braceMatch.get(bodyOpenIdx) : null;
            const fnEnd = bodyCloseIdx != null ? codeTokens[bodyCloseIdx].end : (codeTokens[k]?.end || nameTk.end);
            const doc = getDocBefore(tk.start);
            const paramSig = params.map((p) => p.raw).join(', ');
            const sig = `fn ${nameTk.text}(${paramSig})${returnType ? ` -> ${returnType}` : ''}`;

            // Register parameters as bindings inside body scope
            const scopeStart = bodyOpenIdx != null ? codeTokens[bodyOpenIdx].start : nameTk.start;
            const scopeEnd = fnEnd;
            for (const p of params) {
              if (!p.isSelf && p.name && p.name !== '_') {
                bindings.push({
                  name: p.name,
                  isMut: !!p.isMut,
                  type: p.type,
                  start: p.start,
                  end: p.end,
                  scopeStart,
                  scopeEnd,
                  isParam: true,
                  reassigned: false,
                });
              }
            }

            const fnSym = {
              name: nameTk.text,
              owner: currentTypeContext || null,
              declKind: currentTypeContext ? 'method' : 'fn',
              kind: currentTypeContext ? 6 : 12,
              detail: sig,
              doc,
              params,
              returnType,
              start: tk.start,
              end: fnEnd,
              selStart: nameTk.start,
              selEnd: nameTk.end,
            };
            symbols.push(fnSym);
            if (currentTypeContext) {
              const ownerSym = symbols.find((s) => s.name === currentTypeContext && (s.declKind === 'struct' || s.declKind === 'enum' || s.declKind === 'trait'));
              if (ownerSym) ownerSym.methods.push(fnSym);
            }

            const fnChildren = [];
            if (bodyOpenIdx != null && bodyCloseIdx != null) {
              scanFnBody(bodyOpenIdx + 1, bodyCloseIdx, scopeStart, scopeEnd);
            }
            parentTree.push({
              name: nameTk.text,
              detail: returnType ? `(${paramSig}) -> ${returnType}` : `(${paramSig})`,
              kind: currentTypeContext ? 6 : 12,
              range: makeRange(offsets, tk.start, fnEnd),
              selectionRange: makeRange(offsets, nameTk.start, nameTk.end),
              children: fnChildren,
            });
            i = bodyCloseIdx != null ? bodyCloseIdx + 1 : k + 1;
            continue;
          }
        }

        // `const NAME: T = ...;` / `static NAME: T = ...;` / `type Alias = ...;`
        if (tk.type === 'kw' && (tk.text === 'const' || tk.text === 'static' || tk.text === 'type')) {
          const next = codeTokens[i + 1];
          // Avoid matching `const fn` / `const unsafe fn`
          if (next && next.type === 'ident') {
            let j = i + 2;
            while (j < endIdx && codeTokens[j].text !== ';') j++;
            const symEnd = codeTokens[j]?.end || next.end;
            symbols.push({
              name: next.text,
              declKind: tk.text,
              kind: tk.text === 'type' ? 26 : 14,
              detail: text.slice(tk.start, Math.min(symEnd, tk.start + 90)).trim(),
              doc: getDocBefore(tk.start),
              start: tk.start,
              end: symEnd,
              selStart: next.start,
              selEnd: next.end,
            });
            parentTree.push({
              name: next.text,
              detail: tk.text,
              kind: tk.text === 'type' ? 26 : 14,
              range: makeRange(offsets, tk.start, symEnd),
              selectionRange: makeRange(offsets, next.start, next.end),
            });
            i = j + 1;
            continue;
          }
        }

        // `macro_rules! name { ... }`
        if (tk.type === 'macro' && tk.name === 'macro_rules' && codeTokens[i + 1]?.type === 'ident') {
          const nameTk = codeTokens[i + 1];
          let j = i + 2;
          const closeIdx = codeTokens[j]?.text === '{' ? braceMatch.get(j) : null;
          const mEnd = closeIdx != null ? codeTokens[closeIdx].end : nameTk.end;
          symbols.push({
            name: `${nameTk.text}!`,
            declKind: 'macro',
            kind: 15,
            detail: `macro_rules! ${nameTk.text}`,
            doc: getDocBefore(tk.start),
            start: tk.start,
            end: mEnd,
            selStart: nameTk.start,
            selEnd: nameTk.end,
          });
          parentTree.push({
            name: `${nameTk.text}!`,
            detail: 'macro_rules!',
            kind: 15,
            range: makeRange(offsets, tk.start, mEnd),
            selectionRange: makeRange(offsets, nameTk.start, nameTk.end),
          });
          i = closeIdx != null ? closeIdx + 1 : j + 1;
          continue;
        }

        i++;
      }
    }

    // Scan function body for `let [mut] x [: T] = rhs;`, calls, `.unwrap()`, `println!`/`format!` arg checks
    function scanFnBody(startIdx, endIdx, fnScopeStart, fnScopeEnd) {
      for (let i = startIdx; i < endIdx; i++) {
        const tk = codeTokens[i];

        // `let [mut] ident [: Type] = expr;`
        if (tk.type === 'kw' && tk.text === 'let') {
          let j = i + 1;
          let isMut = false;
          if (codeTokens[j]?.type === 'kw' && codeTokens[j].text === 'mut') {
            isMut = true;
            j++;
          }
          const nameTk = codeTokens[j];
          if (nameTk && nameTk.type === 'ident') {
            j++;
            let explicitType = null;
            if (codeTokens[j]?.text === ':') {
              j++;
              const tStart = codeTokens[j]?.start;
              let d = 0;
              while (j < endIdx) {
                const t = codeTokens[j];
                if (d === 0 && (t.text === '=' || t.text === ';')) break;
                if ('(<['.includes(t.text)) d++;
                else if (')>]'.includes(t.text)) d = Math.max(0, d - 1);
                j++;
              }
              const tEnd = codeTokens[j - 1]?.end;
              if (tStart != null && tEnd != null) explicitType = text.slice(tStart, tEnd).trim();
            }
            let inferredType = null;
            let rhsStart = null;
            let rhsEnd = null;
            if (codeTokens[j]?.text === '=') {
              j++;
              rhsStart = codeTokens[j]?.start;
              let d = 0;
              while (j < endIdx) {
                const t = codeTokens[j];
                if (d === 0 && t.text === ';') break;
                if ('({['.includes(t.text)) d++;
                else if (')}]'.includes(t.text)) d = Math.max(0, d - 1);
                j++;
              }
              rhsEnd = codeTokens[j - 1]?.end;
              if (!explicitType && rhsStart != null && rhsEnd != null) {
                inferredType = inferTypeFromExpr(text.slice(rhsStart, rhsEnd));
              }
              // Check missing semicolon if we hit `}` or newline statement boundary
              const semiTk = codeTokens[j];
              if (!semiTk || semiTk.text !== ';') {
                if (rhsEnd != null) {
                  missingSemiLocations.push({
                    insertOffset: rhsEnd,
                    start: tk.start,
                    end: rhsEnd,
                    message: 'Expected `;` at the end of `let` statement.',
                  });
                }
              }
            }
            if (nameTk.text !== '_') {
              bindings.push({
                name: nameTk.text,
                isMut,
                mutStart: isMut ? codeTokens[i + 1].start : null,
                mutEnd: isMut ? codeTokens[i + 1].end : null,
                type: explicitType || inferredType,
                explicitType: !!explicitType,
                start: nameTk.start,
                end: nameTk.end,
                typeInsertOffset: nameTk.end,
                scopeStart: fnScopeStart,
                scopeEnd: fnScopeEnd,
                isParam: false,
                reassigned: false,
              });
            }
          }
        }

        // Track assignments or `&mut name` or `.push/.pop/.clear/.sort/.retain/.insert/.remove/.take` on `mut` bindings
        if (tk.type === 'ident') {
          const next = codeTokens[i + 1];
          const prev = codeTokens[i - 1];
          const isReassign = next && next.type === 'op' && (next.text === '=' || next.text === '+=' || next.text === '-=' || next.text === '*=' || next.text === '/=');
          const isMutBorrow = prev && prev.type === 'kw' && prev.text === 'mut' && codeTokens[i - 2]?.text === '&';
          const isMutMethod =
            next?.text === '.' &&
            ['push', 'push_str', 'pop', 'clear', 'sort', 'retain', 'insert', 'remove', 'take', 'extend', 'entry'].includes(codeTokens[i + 2]?.text || '');
          if (isReassign || isMutBorrow || isMutMethod) {
            for (let b = bindings.length - 1; b >= 0; b--) {
              if (bindings[b].name === tk.text && tk.start > bindings[b].end) {
                bindings[b].reassigned = true;
                break;
              }
            }
          }
        }

        // `.unwrap()` detection
        if (tk.type === 'ident' && tk.text === 'unwrap' && codeTokens[i - 1]?.text === '.' && codeTokens[i + 1]?.text === '(') {
          const closeP = braceMatch.get(i + 1);
          unwrapLocations.push({
            start: codeTokens[i - 1].start,
            end: closeP != null ? codeTokens[closeP].end : codeTokens[i + 1].end,
          });
        }

        // Function / method call sites `callee(arg1, arg2)`
        if (tk.type === 'ident' && codeTokens[i + 1]?.text === '(') {
          const closeP = braceMatch.get(i + 1);
          if (closeP != null) {
            const argRanges = [];
            let d = 0;
            let aStart = i + 2;
            for (let k = i + 2; k <= closeP; k++) {
              const ct = codeTokens[k];
              if (k === closeP || (d === 0 && ct.text === ',')) {
                if (k > aStart) {
                  argRanges.push({
                    start: codeTokens[aStart].start,
                    end: codeTokens[k - 1].end,
                  });
                }
                aStart = k + 1;
              } else if ('({['.includes(ct.text)) d++;
              else if (')}]'.includes(ct.text)) d = Math.max(0, d - 1);
            }
            callSites.push({ calleeName: tk.text, openIdx: i + 1, closeIdx: closeP, argRanges });
          }
        }

        // `println!` / `eprintln!` / `format!` placeholder count check
        if (tk.type === 'macro' && (tk.name === 'println' || tk.name === 'eprintln' || tk.name === 'format' || tk.name === 'print')) {
          if (codeTokens[i + 1]?.text === '(') {
            const closeP = braceMatch.get(i + 1);
            const fmtTk = codeTokens[i + 2];
            if (closeP != null && fmtTk && fmtTk.type === 'string') {
              // Count top-level comma args after format string
              let commas = 0;
              let d = 0;
              for (let k = i + 3; k < closeP; k++) {
                const ct = codeTokens[k];
                if (d === 0 && ct.text === ',') commas++;
                else if ('({['.includes(ct.text)) d++;
                else if (')}]'.includes(ct.text)) d = Math.max(0, d - 1);
              }
              const stripped = fmtTk.text.replace(/\{\{|\}\}/g, '');
              const placeholders = (stripped.match(/\{[^}]*\}/g) || []).filter((p) => !/\{[A-Za-z_][A-Za-z0-9_]*[:}]/.test(p)).length;
              // Named captures `{var}` don't require positional args, only `{}` or `{0}` or `{:?}`
              const positionalCount = (stripped.match(/\{([0-9]*)(:[^}]*)?\}/g) || []).length;
              if (positionalCount > commas) {
                diagnostics.push({
                  range: makeRange(offsets, fmtTk.start, fmtTk.end),
                  severity: 1,
                  code: 'rust-format-args',
                  source: 'rust',
                  message: `${positionalCount} positional placeholder(s) in format string, but only ${commas} argument(s) provided.`,
                });
              }
            }
          }
        }
      }
    }

    scanBlock(0, codeTokens.length, outlineTree, null);

    // 3. Token occurrence frequency map for unused checks & references
    const identPositions = new Map(); // name -> [{ start, end }]
    for (const tk of codeTokens) {
      if (tk.type === 'ident') {
        let arr = identPositions.get(tk.text);
        if (!arr) {
          arr = [];
          identPositions.set(tk.text, arr);
        }
        arr.push({ start: tk.start, end: tk.end });
      }
    }

    // Missing semicolons
    for (const ms of missingSemiLocations) {
      diagnostics.push({
        range: makeRange(offsets, ms.start, ms.end),
        severity: 1,
        code: 'rust-missing-semicolon',
        source: 'rust',
        message: ms.message,
        data: { insertOffset: ms.insertOffset },
      });
    }

    // Unused imports, unused bindings, unnecessary mut, unwrap hints
    if (settings.unusedWarn) {
      for (const u of uses) {
        const occ = identPositions.get(u.name) || [];
        const externalUses = occ.filter((o) => o.end <= u.start || o.start >= u.end);
        if (externalUses.length === 0) {
          diagnostics.push({
            range: makeRange(offsets, u.start, u.end),
            severity: 2,
            code: 'rust-unused-import',
            source: 'rust',
            tags: [1],
            message: `Unused import: \`${u.name}\`.`,
          });
        }
      }

      for (const b of bindings) {
        if (b.name.startsWith('_')) continue;
        const occ = identPositions.get(b.name) || [];
        const usedInScope = occ.filter(
          (o) => o.start !== b.start && o.start >= b.scopeStart && o.end <= b.scopeEnd,
        );
        if (usedInScope.length === 0) {
          diagnostics.push({
            range: makeRange(offsets, b.start, b.end),
            severity: 2,
            code: 'rust-unused-var',
            source: 'rust',
            tags: [1],
            message: `Unused ${b.isParam ? 'parameter' : 'variable'}: \`${b.name}\` (if intentional, prefix with \`_${b.name}\`).`,
            data: { name: b.name },
          });
        }
        if (b.isMut && !b.reassigned && usedInScope.length > 0 && b.mutStart != null) {
          diagnostics.push({
            range: makeRange(offsets, b.mutStart, b.mutEnd),
            severity: 2,
            code: 'rust-unused-mut',
            source: 'rust',
            message: `Variable \`${b.name}\` does not need to be mutable.`,
            data: { mutStart: b.mutStart, mutEnd: b.mutEnd },
          });
        }
      }
    }

    if (settings.unwrapHint) {
      for (const uw of unwrapLocations) {
        diagnostics.push({
          range: makeRange(offsets, uw.start, uw.end),
          severity: 3,
          code: 'rust-unwrap-hint',
          source: 'rust',
          message: 'Consider propagating errors with `?` or `.expect("reason")` instead of `.unwrap()`.',
        });
      }
    }

    return {
      uri,
      text,
      offsets,
      tokens,
      codeTokens,
      diagnostics,
      symbols,
      outlineTree,
      bindings,
      uses,
      callSites,
      foldingRanges,
      identPositions,
    };
  }

  function getAnalysis(uri) {
    const doc = docs.get(uri);
    if (!doc) return null;
    return analyzeDocument(uri, doc.text);
  }

  function publishDiagnostics(an) {
    if (!an) return;
    sendNotification('textDocument/publishDiagnostics', {
      uri: an.uri,
      diagnostics: settings.diagnosticsEnable ? an.diagnostics : [],
    });
  }

  function analyzeAndPublish(uri) {
    const an = getAnalysis(uri);
    if (an) publishDiagnostics(an);
  }

  // Collect symbols from workspace `.rs` files
  function getWorkspaceSymbols(excludeUri) {
    const out = [];
    for (const [wUri, wText] of workspaceDocs.entries()) {
      if (wUri === excludeUri || !wUri.endsWith('.rs')) continue;
      const an = analyzeDocument(wUri, wText);
      for (const s of an.symbols) {
        out.push({ ...s, uri: wUri, offsets: an.offsets });
      }
    }
    return out;
  }

  function findIdentAtOffset(text, offset) {
    let start = offset;
    while (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) start--;
    let end = offset;
    while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end++;
    if (start === end) return null;
    return { word: text.slice(start, end), start, end };
  }

  // ── Completion Provider ──────────────────────────────────────────────────
  function handleCompletion(params) {
    const an = getAnalysis(params?.textDocument?.uri);
    if (!an) return [];
    const offset = posToOffset(an.offsets, an.text.length, params.position);
    const before = an.text.slice(0, offset);
    const items = [];
    const seen = new Set();

    const addItem = (item) => {
      if (!seen.has(item.label)) {
        seen.add(item.label);
        items.push(item);
      }
    };

    // 1. Derive attribute completion `#[derive(...)]`
    const deriveMatch = before.match(/#\[derive\([^)]*$/);
    if (deriveMatch) {
      for (const tr of COMMON_DERIVES) {
        addItem({ label: tr, kind: 8, detail: `derive trait ${tr}`, documentation: `Auto-implement \`${tr}\`.` });
      }
      return items;
    }

    // 2. Path completion `std::collections::...` or `Type::...`
    const pathMatch = before.match(/([A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*)::[A-Za-z0-9_]*$/);
    if (pathMatch) {
      const prefixPath = pathMatch[1];
      if (STD_PATHS[prefixPath]) {
        for (const seg of STD_PATHS[prefixPath]) {
          const isType = /^[A-Z]/.test(seg);
          addItem({
            label: seg,
            kind: isType ? 7 : 9,
            detail: `${prefixPath}::${seg}`,
            documentation: STD_TYPES[seg]?.doc || `Item in \`${prefixPath}\``,
          });
        }
      }
      const lastSeg = prefixPath.split('::').pop();
      if (STD_TYPES[lastSeg]?.associated) {
        for (const a of STD_TYPES[lastSeg].associated) addItem({ ...a, documentation: a.doc });
      }
      // User-defined struct/enum/impl associated items
      for (const s of [...an.symbols, ...getWorkspaceSymbols(an.uri)]) {
        if (s.name === lastSeg) {
          if (s.declKind === 'enum' && s.members) {
            for (const m of s.members) {
              addItem({ label: m.name, kind: 20, detail: `${s.name}::${m.name}${m.detail}`, documentation: `Variant of \`${s.name}\`.` });
            }
          }
          if (s.methods) {
            for (const mt of s.methods) {
              addItem({
                label: mt.name,
                kind: 2,
                detail: mt.detail,
                insertText: `${mt.name}(${(mt.params || []).filter((p) => !p.isSelf).map((p, idx) => `\${${idx + 1}:${p.name}}`).join(', ')})`,
                insertTextFormat: 2,
                documentation: mt.doc || mt.detail,
              });
            }
          }
        }
      }
      return items;
    }

    // 3. Dot / method / field / postfix completion (`receiver.`)
    const dotMatch = before.match(/([A-Za-z_][A-Za-z0-9_]*)\.[A-Za-z0-9_]*$/);
    if (dotMatch) {
      const receiver = dotMatch[1];
      // Resolve receiver type from bindings in active document
      let recvType = null;
      for (let b = an.bindings.length - 1; b >= 0; b--) {
        if (an.bindings[b].name === receiver && an.bindings[b].start <= offset) {
          recvType = an.bindings[b].type;
          break;
        }
      }
      const baseType = normalizeBaseType(recvType);

      if (baseType && STD_TYPES[baseType]?.members) {
        for (const m of STD_TYPES[baseType].members) {
          addItem({ ...m, insertTextFormat: 2, sortText: `0_${m.label}`, documentation: m.doc });
        }
      }

      // User-defined struct fields & impl methods
      if (baseType) {
        for (const s of [...an.symbols, ...getWorkspaceSymbols(an.uri)]) {
          if (s.name === baseType) {
            for (const f of s.members || []) {
              addItem({ label: f.name, kind: 5, detail: f.detail || 'field', sortText: `0_${f.name}` });
            }
            for (const mt of s.methods || []) {
              const callParams = (mt.params || []).filter((p) => !p.isSelf);
              addItem({
                label: mt.name,
                kind: 2,
                detail: mt.detail,
                insertText: `${mt.name}(${callParams.map((p, idx) => `\${${idx + 1}:${p.name}}`).join(', ')})`,
                insertTextFormat: 2,
                sortText: `0_${mt.name}`,
                documentation: mt.doc,
              });
            }
          }
        }
      }

      // If receiver type unknown, also surface common Option/Result/Vec/Iterator/String methods
      if (!baseType || !STD_TYPES[baseType]) {
        for (const key of ['Option', 'Result', 'Vec', 'String', 'Iterator']) {
          for (const m of STD_TYPES[key].members.slice(0, 6)) {
            addItem({ ...m, insertTextFormat: 2, sortText: `1_${m.label}`, documentation: m.doc });
          }
        }
      }

      for (const um of UNIVERSAL_METHODS) {
        addItem({ ...um, insertTextFormat: 2, sortText: `2_${um.label}`, documentation: um.doc });
      }

      // Postfix completions (`.some`, `.ok`, `.err`, `.match`, `.dbg`, `.vec`)
      if (settings.postfixEnable) {
        const lineStart = before.lastIndexOf('\n') + 1;
        const partial = before.slice(before.lastIndexOf('.') + 1);
        addItem({
          label: 'some',
          kind: 15,
          detail: 'Postfix: Some(expr)',
          documentation: `Wraps \`${receiver}\` in \`Some(${receiver})\`.`,
          sortText: '3_some',
          additionalTextEdits: [],
          insertText: `Some(${receiver})`,
        });
        addItem({ label: 'ok', kind: 15, detail: 'Postfix: Ok(expr)', documentation: 'Wraps expression in `Ok(...)`.', sortText: '3_ok', insertText: `Ok(${receiver})` });
        addItem({ label: 'err', kind: 15, detail: 'Postfix: Err(expr)', documentation: 'Wraps expression in `Err(...)`.', sortText: '3_err', insertText: `Err(${receiver})` });
        addItem({ label: 'dbg', kind: 15, detail: 'Postfix: dbg!(expr)', documentation: 'Wraps expression in `dbg!(...)`.', sortText: '3_dbg', insertText: `dbg!(${receiver})` });
        addItem({ label: 'match', kind: 15, detail: 'Postfix: match expr { ... }', documentation: 'Generates a `match` arm block.', sortText: '3_match', insertText: `match ${receiver} {\n\t\${1:Some(v)} => \${2},\n\t\${3:None} => \${4},\n}`, insertTextFormat: 2 });
        void lineStart;
        void partial;
      }

      return items;
    }

    // 4. General scope completions: bindings, file symbols, workspace symbols, macros, std prelude, keywords
    for (const b of an.bindings) {
      if (b.start <= offset && offset <= b.scopeEnd) {
        addItem({
          label: b.name,
          kind: b.isParam ? 6 : 6,
          detail: `${b.isMut ? 'mut ' : ''}${b.name}${b.type ? `: ${b.type}` : ''}`,
          sortText: `0_${b.name}`,
        });
      }
    }

    for (const s of [...an.symbols, ...getWorkspaceSymbols(an.uri)]) {
      const cleanName = s.name.replace(/!$/, '');
      if (s.declKind === 'fn') {
        const args = (s.params || []).map((p, idx) => `\${${idx + 1}:${p.name}}`).join(', ');
        addItem({
          label: cleanName,
          kind: s.kind,
          detail: s.detail,
          documentation: s.doc,
          insertText: `${cleanName}(${args})`,
          insertTextFormat: 2,
          sortText: `1_${cleanName}`,
        });
      } else {
        addItem({
          label: cleanName,
          kind: s.kind,
          detail: s.detail,
          documentation: s.doc,
          sortText: `1_${cleanName}`,
        });
      }
    }

    for (const [tName, meta] of Object.entries(STD_TYPES)) {
      addItem({ label: tName, kind: 7, detail: `std prelude ${tName}`, documentation: meta.doc, sortText: `2_${tName}` });
    }
    for (const m of MACROS) {
      addItem({ ...m, insertTextFormat: 2, sortText: `2_${m.label}`, documentation: m.doc });
    }
    for (const p of RUST_PRIMITIVES) {
      addItem({ label: p, kind: 25, detail: `primitive ${p}`, sortText: `3_${p}` });
    }
    for (const kw of RUST_KEYWORDS) {
      addItem({ label: kw, kind: 14, detail: 'keyword', sortText: `4_${kw}` });
    }

    return items;
  }

  // ── Hover Provider ───────────────────────────────────────────────────────
  function handleHover(params) {
    const an = getAnalysis(params?.textDocument?.uri);
    if (!an) return null;
    const offset = posToOffset(an.offsets, an.text.length, params.position);
    const id = findIdentAtOffset(an.text, offset);
    if (!id) return null;

    // 1. Check active bindings in scope
    for (let b = an.bindings.length - 1; b >= 0; b--) {
      const bind = an.bindings[b];
      if (bind.name === id.word && offset >= bind.start && offset <= bind.scopeEnd) {
        const typeStr = bind.type || '_';
        return {
          range: makeRange(an.offsets, id.start, id.end),
          contents: {
            kind: 'markdown',
            value: `\`\`\`rust\n${bind.isParam ? '' : 'let '}${bind.isMut ? 'mut ' : ''}${bind.name}: ${typeStr}\n\`\`\``,
          },
        };
      }
    }

    // 2. Check active + workspace symbols
    const sym = [...an.symbols, ...getWorkspaceSymbols(an.uri)].find((s) => s.name === id.word || s.name === `${id.word}!`);
    if (sym) {
      const md = [`\`\`\`rust\n${sym.detail}\n\`\`\``];
      if (sym.doc) md.push(sym.doc);
      return {
        range: makeRange(an.offsets, id.start, id.end),
        contents: { kind: 'markdown', value: md.join('\n\n') },
      };
    }

    // 3. Check stdlib types & macros & methods
    if (STD_TYPES[id.word]) {
      return {
        range: makeRange(an.offsets, id.start, id.end),
        contents: { kind: 'markdown', value: `\`\`\`rust\nstd ${id.word}\n\`\`\`\n\n${STD_TYPES[id.word].doc}` },
      };
    }
    const mac = MACROS.find((m) => m.label === `${id.word}!`);
    if (mac) {
      return {
        range: makeRange(an.offsets, id.start, id.end),
        contents: { kind: 'markdown', value: `\`\`\`rust\n${mac.detail}\n\`\`\`\n\n${mac.doc}` },
      };
    }
    for (const meta of Object.values(STD_TYPES)) {
      const mem = [...(meta.members || []), ...(meta.associated || [])].find((m) => m.label === id.word);
      if (mem) {
        return {
          range: makeRange(an.offsets, id.start, id.end),
          contents: { kind: 'markdown', value: `\`\`\`rust\n${mem.detail}\n\`\`\`\n\n${mem.doc}` },
        };
      }
    }
    return null;
  }

  // ── Signature Help ───────────────────────────────────────────────────────
  function handleSignatureHelp(params) {
    const an = getAnalysis(params?.textDocument?.uri);
    if (!an) return null;
    const offset = posToOffset(an.offsets, an.text.length, params.position);

    // Find enclosing '('
    let depth = 0;
    let openParen = -1;
    let commas = 0;
    for (let i = offset - 1; i >= 0; i--) {
      const ch = an.text[i];
      if (ch === ')' || ch === ']' || ch === '}') depth++;
      else if (ch === '(' || ch === '[' || ch === '{') {
        if (depth === 0 && ch === '(') {
          openParen = i;
          break;
        }
        depth = Math.max(0, depth - 1);
      } else if (ch === ',' && depth === 0) {
        commas++;
      }
    }
    if (openParen < 0) return null;
    const callee = findIdentAtOffset(an.text, openParen);
    if (!callee) return null;

    const fnSym = [...an.symbols, ...getWorkspaceSymbols(an.uri)].find(
      (s) => s.name === callee.word && (s.declKind === 'fn' || s.declKind === 'method'),
    );
    if (fnSym && fnSym.params) {
      const nonSelf = fnSym.params.filter((p) => !p.isSelf);
      return {
        signatures: [
          {
            label: fnSym.detail,
            documentation: fnSym.doc || undefined,
            parameters: nonSelf.map((p) => ({ label: p.raw })),
          },
        ],
        activeSignature: 0,
        activeParameter: Math.min(commas, Math.max(0, nonSelf.length - 1)),
      };
    }

    for (const meta of Object.values(STD_TYPES)) {
      const mem = [...(meta.members || []), ...(meta.associated || [])].find((m) => m.label === callee.word && m.params);
      if (mem) {
        return {
          signatures: [
            {
              label: mem.detail,
              documentation: mem.doc,
              parameters: mem.params.map((p) => ({ label: p })),
            },
          ],
          activeSignature: 0,
          activeParameter: Math.min(commas, mem.params.length - 1),
        };
      }
    }
    return null;
  }

  // ── Definition / References / Highlights / Rename ────────────────────────
  function handleDefinition(params) {
    const an = getAnalysis(params?.textDocument?.uri);
    if (!an) return null;
    const offset = posToOffset(an.offsets, an.text.length, params.position);
    const id = findIdentAtOffset(an.text, offset);
    if (!id) return null;

    for (let b = an.bindings.length - 1; b >= 0; b--) {
      const bind = an.bindings[b];
      if (bind.name === id.word && offset >= bind.start && offset <= bind.scopeEnd) {
        return { uri: an.uri, range: makeRange(an.offsets, bind.start, bind.end) };
      }
    }

    const sym = an.symbols.find((s) => s.name === id.word);
    if (sym) {
      return { uri: an.uri, range: makeRange(an.offsets, sym.selStart, sym.selEnd) };
    }

    const wSym = getWorkspaceSymbols(an.uri).find((s) => s.name === id.word);
    if (wSym) {
      return { uri: wSym.uri, range: makeRange(wSym.offsets, wSym.selStart, wSym.selEnd) };
    }
    return null;
  }

  function handleReferences(params) {
    const an = getAnalysis(params?.textDocument?.uri);
    if (!an) return [];
    const offset = posToOffset(an.offsets, an.text.length, params.position);
    const id = findIdentAtOffset(an.text, offset);
    if (!id) return [];

    const locations = [];
    // If local binding, restrict to local scope
    const localBind = [...an.bindings].reverse().find(
      (b) => b.name === id.word && offset >= b.start && offset <= b.scopeEnd,
    );
    if (localBind) {
      const occ = an.identPositions.get(id.word) || [];
      for (const o of occ) {
        if (o.start >= localBind.start && o.end <= localBind.scopeEnd) {
          locations.push({ uri: an.uri, range: makeRange(an.offsets, o.start, o.end) });
        }
      }
      return locations;
    }

    for (const o of an.identPositions.get(id.word) || []) {
      locations.push({ uri: an.uri, range: makeRange(an.offsets, o.start, o.end) });
    }
    for (const [wUri, wText] of workspaceDocs.entries()) {
      if (wUri === an.uri || !wUri.endsWith('.rs')) continue;
      const wan = analyzeDocument(wUri, wText);
      for (const o of wan.identPositions.get(id.word) || []) {
        locations.push({ uri: wUri, range: makeRange(wan.offsets, o.start, o.end) });
      }
    }
    return locations;
  }

  function handleDocumentHighlight(params) {
    const an = getAnalysis(params?.textDocument?.uri);
    if (!an) return [];
    const offset = posToOffset(an.offsets, an.text.length, params.position);
    const id = findIdentAtOffset(an.text, offset);
    if (!id) return [];
    return (an.identPositions.get(id.word) || []).map((o) => ({
      range: makeRange(an.offsets, o.start, o.end),
      kind: 1,
    }));
  }

  function handlePrepareRename(params) {
    const an = getAnalysis(params?.textDocument?.uri);
    if (!an) return null;
    const offset = posToOffset(an.offsets, an.text.length, params.position);
    const id = findIdentAtOffset(an.text, offset);
    if (!id || RUST_KEYWORDS.includes(id.word)) return null;
    return { range: makeRange(an.offsets, id.start, id.end), placeholder: id.word };
  }

  function handleRename(params) {
    const refs = handleReferences(params);
    const newName = params?.newName;
    if (!refs.length || !newName) return { changes: {} };
    const changes = {};
    for (const r of refs) {
      if (!changes[r.uri]) changes[r.uri] = [];
      changes[r.uri].push({ range: r.range, newText: newName });
    }
    return { changes };
  }

  // ── Code Actions (Quick Fixes) ───────────────────────────────────────────
  function handleCodeAction(params) {
    const uri = params?.textDocument?.uri;
    const an = getAnalysis(uri);
    if (!an) return [];
    const actions = [];
    const reqDiags = params?.context?.diagnostics || [];

    for (const d of reqDiags) {
      if (d.code === 'rust-unused-var') {
        const name = d.data?.name || an.text.slice(
          posToOffset(an.offsets, an.text.length, d.range.start),
          posToOffset(an.offsets, an.text.length, d.range.end),
        );
        actions.push({
          title: `Prefix unused identifier with \`_${name}\``,
          kind: 'quickfix',
          diagnostics: [d],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [{ range: { start: d.range.start, end: d.range.start }, newText: '_' }],
            },
          },
        });
      }

      if (d.code === 'rust-unused-mut') {
        const endPos = d.range.end;
        const nextCharOff = posToOffset(an.offsets, an.text.length, endPos);
        const delEnd = an.text[nextCharOff] === ' ' ? offsetToPos(an.offsets, nextCharOff + 1) : endPos;
        actions.push({
          title: 'Remove unnecessary `mut` qualifier',
          kind: 'quickfix',
          diagnostics: [d],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [{ range: { start: d.range.start, end: delEnd }, newText: '' }],
            },
          },
        });
      }

      if (d.code === 'rust-unwrap-hint') {
        actions.push({
          title: 'Replace `.unwrap()` with `?`',
          kind: 'quickfix',
          diagnostics: [d],
          edit: {
            changes: {
              [uri]: [{ range: d.range, newText: '?' }],
            },
          },
        });
        actions.push({
          title: 'Replace `.unwrap()` with `.expect("...")`',
          kind: 'quickfix',
          diagnostics: [d],
          edit: {
            changes: {
              [uri]: [{ range: d.range, newText: '.expect("value should be present")' }],
            },
          },
        });
      }

      if (d.code === 'rust-missing-semicolon' && d.data?.insertOffset != null) {
        const pos = offsetToPos(an.offsets, d.data.insertOffset);
        actions.push({
          title: 'Insert missing `;`',
          kind: 'quickfix',
          diagnostics: [d],
          isPreferred: true,
          edit: {
            changes: {
              [uri]: [{ range: { start: pos, end: pos }, newText: ';' }],
            },
          },
        });
      }

      if (d.code === 'rust-unused-import') {
        const line = d.range.start.line;
        const lineText = an.text.split('\n')[line] || '';
        if (/^\s*use\s+/.test(lineText) && !lineText.includes('{')) {
          actions.push({
            title: 'Remove unused `use` statement',
            kind: 'quickfix',
            diagnostics: [d],
            edit: {
              changes: {
                [uri]: [{ range: { start: { line, character: 0 }, end: { line: line + 1, character: 0 } }, newText: '' }],
              },
            },
          });
        }
      }
    }

    // Contextual `#[derive(Debug, Clone)]` on struct/enum under cursor
    const cursorLine = params?.range?.start?.line ?? 0;
    const structOrEnum = an.symbols.find(
      (s) => (s.declKind === 'struct' || s.declKind === 'enum') && offsetToPos(an.offsets, s.start).line === cursorLine,
    );
    if (structOrEnum) {
      const lineBefore = cursorLine > 0 ? (an.text.split('\n')[cursorLine - 1] || '') : '';
      if (!lineBefore.includes('#[derive(')) {
        const indentMatch = (an.text.split('\n')[cursorLine] || '').match(/^(\s*)/);
        const indent = indentMatch ? indentMatch[1] : '';
        actions.push({
          title: 'Add `#[derive(Debug, Clone)]`',
          kind: 'refactor',
          edit: {
            changes: {
              [uri]: [{ range: { start: { line: cursorLine, character: 0 }, end: { line: cursorLine, character: 0 } }, newText: `${indent}#[derive(Debug, Clone)]\n` }],
            },
          },
        });
      }
    }

    return actions;
  }

  // ── Document Formatting (rustfmt style) ──────────────────────────────────
  function handleFormatting(params) {
    const an = getAnalysis(params?.textDocument?.uri);
    if (!an) return [];
    const tabSize = params?.options?.tabSize || settings.tabSize || 4;
    const unit = ' '.repeat(Math.max(2, Math.min(8, tabSize)));
    const lines = an.text.replace(/\r\n/g, '\n').split('\n');
    let indent = 0;
    const formattedLines = [];

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        if (formattedLines.length && formattedLines[formattedLines.length - 1] !== '') {
          formattedLines.push('');
        }
        continue;
      }
      if (/^[}\])]/.test(trimmed)) {
        indent = Math.max(0, indent - 1);
      }
      formattedLines.push(unit.repeat(indent) + trimmed);
      const stripped = trimmed.replace(/\/\/.*$/, '').replace(/"([^"\\]|\\.)*"/g, '');
      const opens = (stripped.match(/[{\[(]/g) || []).length;
      const closes = (stripped.match(/[}\])]/g) || []).length;
      if (opens > closes && !/^[}\])]/.test(trimmed)) indent += opens - closes;
      else if (opens > closes && /^[}\])]/.test(trimmed)) indent += opens - closes + 1;
      else if (closes > opens && !/^[}\])]/.test(trimmed)) indent = Math.max(0, indent - (closes - opens));
    }

    const formatted = formattedLines.join('\n').trimEnd() + '\n';
    if (formatted === an.text) return [];
    return [
      {
        range: {
          start: { line: 0, character: 0 },
          end: { line: lines.length, character: 0 },
        },
        newText: formatted,
      },
    ];
  }

  // ── Inlay Hints (Variable Types + Parameter Names) ───────────────────────
  function handleInlayHints(params) {
    const an = getAnalysis(params?.textDocument?.uri);
    if (!an) return [];
    const hints = [];

    if (settings.inlayTypeHints) {
      for (const b of an.bindings) {
        if (!b.isParam && !b.explicitType && b.type) {
          hints.push({
            position: offsetToPos(an.offsets, b.typeInsertOffset),
            label: `: ${b.type}`,
            kind: 1,
            paddingLeft: false,
            paddingRight: false,
          });
        }
      }
    }

    if (settings.inlayParamHints) {
      const fnMap = new Map();
      for (const s of [...an.symbols, ...getWorkspaceSymbols(an.uri)]) {
        if ((s.declKind === 'fn' || s.declKind === 'method') && s.params?.length) {
          fnMap.set(s.name, s.params.filter((p) => !p.isSelf));
        }
      }
      for (const cs of an.callSites) {
        const fnParams = fnMap.get(cs.calleeName);
        if (!fnParams) continue;
        for (let idx = 0; idx < Math.min(cs.argRanges.length, fnParams.length); idx++) {
          const ar = cs.argRanges[idx];
          const pName = fnParams[idx].name;
          const argText = an.text.slice(ar.start, ar.end).trim();
          if (argText !== pName && !argText.startsWith(`${pName}:`)) {
            hints.push({
              position: offsetToPos(an.offsets, ar.start),
              label: `${pName}:`,
              kind: 2,
              paddingRight: true,
            });
          }
        }
      }
    }

    return hints;
  }

  // ── Semantic Tokens ──────────────────────────────────────────────────────
  function handleSemanticTokens(params) {
    const an = getAnalysis(params?.textDocument?.uri);
    if (!an) return { data: [] };

    const TOKEN_TYPES = {
      namespace: 0, type: 1, class: 2, enum: 3, interface: 4, struct: 5,
      typeParameter: 6, parameter: 7, variable: 8, property: 9, enumMember: 10,
      event: 11, function: 12, method: 13, macro: 14, keyword: 15, modifier: 16,
      comment: 17, string: 18, number: 19, regexp: 20, operator: 21, decorator: 22,
    };

    const symKindByName = new Map();
    for (const s of an.symbols) {
      if (s.declKind === 'struct') symKindByName.set(s.name, TOKEN_TYPES.struct);
      else if (s.declKind === 'enum') symKindByName.set(s.name, TOKEN_TYPES.enum);
      else if (s.declKind === 'trait') symKindByName.set(s.name, TOKEN_TYPES.interface);
      else if (s.declKind === 'mod') symKindByName.set(s.name, TOKEN_TYPES.namespace);
      else if (s.declKind === 'fn') symKindByName.set(s.name, TOKEN_TYPES.function);
      else if (s.declKind === 'method') symKindByName.set(s.name, TOKEN_TYPES.method);
    }
    const paramNames = new Set(an.bindings.filter((b) => b.isParam).map((b) => b.name));
    const primSet = new Set(RUST_PRIMITIVES);

    const raw = [];
    for (const tk of an.tokens) {
      let typeIdx = null;
      if (tk.type === 'kw') typeIdx = TOKEN_TYPES.keyword;
      else if (tk.type === 'macro') typeIdx = TOKEN_TYPES.macro;
      else if (tk.type === 'comment') typeIdx = TOKEN_TYPES.comment;
      else if (tk.type === 'string' || tk.type === 'char') typeIdx = TOKEN_TYPES.string;
      else if (tk.type === 'number') typeIdx = TOKEN_TYPES.number;
      else if (tk.type === 'lifetime') typeIdx = TOKEN_TYPES.typeParameter;
      else if (tk.type === 'ident') {
        if (primSet.has(tk.text) || STD_TYPES[tk.text]) typeIdx = TOKEN_TYPES.type;
        else if (symKindByName.has(tk.text)) typeIdx = symKindByName.get(tk.text);
        else if (paramNames.has(tk.text)) typeIdx = TOKEN_TYPES.parameter;
        else if (/^[A-Z][A-Za-z0-9_]*$/.test(tk.text)) typeIdx = TOKEN_TYPES.type;
      }
      if (typeIdx == null) continue;
      const pos = offsetToPos(an.offsets, tk.start);
      const endPos = offsetToPos(an.offsets, tk.end);
      if (pos.line !== endPos.line) continue; // single-line tokens for clean delta encoding
      raw.push({ line: pos.line, char: pos.character, len: tk.end - tk.start, typeIdx });
    }

    raw.sort((a, b) => a.line - b.line || a.char - b.char);
    const data = [];
    let prevLine = 0;
    let prevChar = 0;
    for (const rt of raw) {
      const deltaLine = rt.line - prevLine;
      const deltaChar = deltaLine === 0 ? rt.char - prevChar : rt.char;
      data.push(deltaLine, deltaChar, rt.len, rt.typeIdx, 0);
      prevLine = rt.line;
      prevChar = rt.char;
    }
    return { data };
  }

  function applyConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    const flat = (k, fb) => (cfg[k] !== undefined ? cfg[k] : fb);
    settings = {
      diagnosticsEnable: flat('rust-analyzer.check.enable', cfg.diagnosticsEnable ?? true) !== false,
      unusedWarn: flat('rust-analyzer.diagnostics.unused', true) !== false,
      unwrapHint: flat('rust-analyzer.diagnostics.unwrapHint', true) !== false,
      postfixEnable: flat('rust-analyzer.completion.postfix.enable', true) !== false,
      inlayTypeHints: flat('rust-analyzer.inlayHints.typeHints.enable', cfg.inlayHints ?? true) !== false,
      inlayParamHints: flat('rust-analyzer.inlayHints.parameterHints.enable', cfg.inlayHints ?? true) !== false,
      tabSize: Number(flat('rust-analyzer.rustfmt.tabSize', flat('editor.tabSize', 4))) || 4,
    };
  }

  // ── JSON-RPC 2.0 Message Loop ────────────────────────────────────────────
  self.onmessage = function (ev) {
    const msg = ev && ev.data;
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;

    try {
      if (method === 'initialize') {
        applyConfig(params?.initializationOptions);
        sendResult(id, {
          capabilities: {
            textDocumentSync: 1,
            completionProvider: { triggerCharacters: ['.', ':', '[', '('] },
            hoverProvider: true,
            signatureHelpProvider: { triggerCharacters: ['(', ','] },
            definitionProvider: true,
            referencesProvider: true,
            documentHighlightProvider: true,
            documentSymbolProvider: true,
            renameProvider: { prepareProvider: true },
            foldingRangeProvider: true,
            codeActionProvider: { codeActionKinds: ['quickfix', 'refactor'] },
            documentFormattingProvider: true,
            inlayHintProvider: true,
            semanticTokensProvider: {
              legend: {
                tokenTypes: [
                  'namespace', 'type', 'class', 'enum', 'interface', 'struct', 'typeParameter',
                  'parameter', 'variable', 'property', 'enumMember', 'event', 'function',
                  'method', 'macro', 'keyword', 'modifier', 'comment', 'string', 'number',
                  'regexp', 'operator', 'decorator',
                ],
                tokenModifiers: ['declaration', 'definition', 'readonly', 'static', 'deprecated'],
              },
              full: true,
            },
          },
        });
        return;
      }

      if (method === 'initialized') return;
      if (method === 'shutdown') {
        if (id != null) sendResult(id, null);
        return;
      }
      if (method === 'exit') {
        self.close?.();
        return;
      }

      if (method === 'mscode/syncWorkspaceFiles') {
        const files = Array.isArray(params?.files) ? params.files : [];
        for (const f of files) {
          if (f && typeof f.uri === 'string' && typeof f.text === 'string') {
            workspaceDocs.set(f.uri, f.text);
          }
        }
        return;
      }

      if (method === 'workspace/didChangeConfiguration') {
        applyConfig(params?.settings);
        for (const uri of docs.keys()) analyzeAndPublish(uri);
        return;
      }

      if (method === 'textDocument/didOpen') {
        const td = params?.textDocument;
        if (td?.uri) {
          docs.set(td.uri, { uri: td.uri, text: td.text || '', version: td.version || 1 });
          workspaceDocs.set(td.uri, td.text || '');
          analyzeAndPublish(td.uri);
        }
        return;
      }

      if (method === 'textDocument/didChange') {
        const uri = params?.textDocument?.uri;
        const changes = params?.contentChanges;
        if (uri && Array.isArray(changes) && changes.length) {
          const prev = docs.get(uri) || { uri, text: '', version: 1 };
          const nextText = changes[changes.length - 1].text;
          if (typeof nextText === 'string') {
            prev.text = nextText;
            prev.version = params.textDocument.version || prev.version + 1;
            docs.set(uri, prev);
            workspaceDocs.set(uri, nextText);
            analyzeAndPublish(uri);
          }
        }
        return;
      }

      if (method === 'textDocument/didClose') {
        const uri = params?.textDocument?.uri;
        if (uri) docs.delete(uri);
        return;
      }

      if (id == null) return;

      switch (method) {
        case 'textDocument/completion':
          sendResult(id, handleCompletion(params));
          break;
        case 'textDocument/hover':
          sendResult(id, handleHover(params));
          break;
        case 'textDocument/signatureHelp':
          sendResult(id, handleSignatureHelp(params));
          break;
        case 'textDocument/definition':
          sendResult(id, handleDefinition(params));
          break;
        case 'textDocument/references':
          sendResult(id, handleReferences(params));
          break;
        case 'textDocument/documentHighlight':
          sendResult(id, handleDocumentHighlight(params));
          break;
        case 'textDocument/documentSymbol': {
          const an = getAnalysis(params?.textDocument?.uri);
          sendResult(id, an ? an.outlineTree : []);
          break;
        }
        case 'textDocument/prepareRename':
          sendResult(id, handlePrepareRename(params));
          break;
        case 'textDocument/rename':
          sendResult(id, handleRename(params));
          break;
        case 'textDocument/foldingRange': {
          const an = getAnalysis(params?.textDocument?.uri);
          sendResult(id, an ? an.foldingRanges : []);
          break;
        }
        case 'textDocument/codeAction':
          sendResult(id, handleCodeAction(params));
          break;
        case 'textDocument/formatting':
          sendResult(id, handleFormatting(params));
          break;
        case 'textDocument/inlayHint':
          sendResult(id, handleInlayHints(params));
          break;
        case 'textDocument/semanticTokens/full':
          sendResult(id, handleSemanticTokens(params));
          break;
        default:
          sendResult(id, null);
      }
    } catch (err) {
      if (id != null) sendError(id, -32603, err && err.message ? err.message : String(err));
    }
  };
}

export const RUST_WORKER_CODE = `(${rustLspWorkerMain.toString()})();`;
