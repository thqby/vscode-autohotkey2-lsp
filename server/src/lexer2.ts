import { existsSync, statSync } from 'fs';
import { join, resolve } from 'path';
import { MarkupContent, Position } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import {
	URI, ahkVars, ahkWinapi, builtinLexs, diagnostic, isScriptEntryEqual, lexers,
	openAndParse, parseInclude, restorePath, utils
} from './common';
import {
	ANY, ARRAY, BLANK, EMPTY_TOKEN, FLOAT, INTEGER, Lexer,
	NUMBER, STRING, UNSET, VARREF, VOID, ZERO_RANGE,
	ahkModule, ahkVersion, alpha_3, alpha_31, createModules, escape_str,
	getImportPath, isContinuousLine, isIdentifier, isYieldsOperand,
	resolveVarAlias, sym_related_msg, sym_type
} from './lexer';
import { SymbolKind } from './lsp-enums';
import {
	AhkSymbol, ClassNode, Context, FuncNode, Import, Module,
	ParamInfo, Property, ScopeType, Token, TokenType, USAGE, Variable, Wildcard
} from './types';

//#region type Inference
let can_cache_types = false;
export function decltypeExpr(lex: Lexer, tk: Token, end_pos: number | Position,
	_this?: ClassNode, bc_mode = true): AhkSymbol[] & { operand?: Token[] } {
	const stack: Token[] = [], op_stack: Token[] = [], { document, tokens } = lex;
	let operand = [0], pre = EMPTY_TOKEN, end: number, t, tt;
	if (typeof end_pos === 'object')
		end = document.offsetAt(end_pos);
	else end = end_pos;
	loop: while (tk && tk.offset < end) {
		switch (tk.type) {
			case TokenType.String:
			case TokenType.Number:
				if (check_concat())
					break loop;
				stack.push(tk), pre = tk;
				break;
			case TokenType.Identifier:
				if (check_concat())
					break loop;
				stack.push(tk), pre = tk;
				if (tk.symbol) {
					tk = lex.findToken(document.offsetAt(tk.symbol!.range.end), true);
					continue;
				} else if (tk.callsite) {
					if (tk.next_token_offset >= end || tk.next_token_offset === -1)
						break loop;
					stack.push(t = {
						content: '', type: TokenType.Invoke,
						paraminfo: tk.callsite.paraminfo ?? tk.paraminfo
					} as Token);
					tk = tokens[tk.next_token_offset];
					t.data = tk?.content === '(' ? InvokeFlag.CALL : InvokeFlag.PROP;
					if (!tk || !(tk = tokens[tk.next_pair_pos!])) {
						stack.length = 0;
						break loop;
					}
				}
				break;
			case TokenType.Dot: {
				let data = InvokeFlag.PROP;
				if ((tk = tokens[tk.next_token_offset])?.type === TokenType.Identifier) {
					t = tokens[tk.next_token_offset];
					if (t?.content === '[' && t.topofline < 1 || t?.content === '(' && !t.prefix_is_whitespace) {
						const call = { content: tk.content, data, type: TokenType.Invoke } as Token<InvokeFlag>;
						stack.push(call);
						if (t.offset >= end)
							break loop;
						t.content === '(' && (call.data! |= InvokeFlag.CALL);
						call.paraminfo = t.paraminfo;
						if (!(tk = tokens[t.next_pair_pos!])) {
							stack.length = 0;
							break loop;
						}
						break;
					}
					if (t?.content === '%' && !t.prefix_is_whitespace && t.previous_pair_pos === undefined)
						skip_operand();
					else
						stack.push({ content: tk.content, data, type: TokenType.Invoke } as Token);
				} else if (tk?.type === TokenType.BracketStart) {
					if (tk.offset >= end)
						break loop;
					tk.content === '(' && (data |= InvokeFlag.CALL);
					stack.push({
						content: '', type: TokenType.Invoke,
						data, paraminfo: tk.paraminfo
					} as Token);
					if (!(tk = tokens[tk.next_pair_pos!])) {
						stack.length = 0;
						break loop;
					}
				} else skip_operand();
				break;
			}
			case TokenType.Operator:
				if (tk.content === '%' && tk.previous_pair_pos === undefined) {
					if (!tk.prefix_is_whitespace)
						skip_operand();
					else {
						if (check_concat())
							break loop;
						skip_operand();
					}
					break;
				}
			// fall through
			case TokenType.Assign:
				if (op_push(tk))
					break loop;
				break;
			case TokenType.BracketStart:
				if (!(tk = tokens[(t = tk).next_pair_pos!])) {
					stack.length = 0;
					break loop;
				}
				if (!t.symbol && (!t.prefix_is_whitespace || t.content === '[' && t.topofline < 1) &&
					(pre.op_type === 1 || [TokenType.Identifier, TokenType.Number, TokenType.String, TokenType.BracketEnd].includes(pre.type) ||
						pre.type === TokenType.BlockEnd && (tt = tokens[pre.previous_pair_pos!]) && (tt.data ?? tt.in_expr !== undefined))) {
					stack.push({
						content: '', type: TokenType.Invoke,
						paraminfo: t.paraminfo, data: t.content === '(' ? InvokeFlag.CALL : InvokeFlag.PROP
					} as Token);
				} else if (t.content === '[') {
					stack.push({ symbol: ARRAY } as Token);
				} else {
					if (check_concat())
						break loop;
					stack.push(t);
					if (t.symbol) {
						pre = tk;
						tk = lex.findToken(document.offsetAt(t.symbol!.range.end), true);
						continue;
					}
				}
				pre = tk;
				break;
			case TokenType.BlockStart:
				if (!(tk = tokens[(t = tk).next_pair_pos!])) {
					stack.length = 0;
					break loop;
				}
				stack.push(t);
				break;
			case TokenType.Comment:
			case TokenType.InlineComment:
			case TokenType.BlockComment:
				break;
			case TokenType.Comma:
				stack.length = op_stack.length = 0;
				pre = EMPTY_TOKEN, operand = [0];
				break;
			case TokenType.BlockEnd:
			case TokenType.BracketEnd:
				if (tk.offset === end - 1)
					break loop;
			// fall through
			default:
				stack.length = 0;
				break loop;
		}
		tk = tokens[tk.next_token_offset];
	}
	if (!stack.length)
		return [ANY];
	while ((tk = op_stack.pop()!))
		calculate(tk);
	return decltypeExpr2(lex, stack, _this, bc_mode);
	function calculate(op: Token) {
		let l = operand.pop(), ret = { content: '', type: TokenType.Number } as Token;
		const rv = stack.splice(l ?? 0);
		if (l === undefined || !rv.length)
			return !(stack.length = 0);
		switch (op.op_type ?? (op.type === TokenType.Assign && 0)) {
			case -1:
				if (op.content === '&' && rv[0]?.offset && rv[0].type === TokenType.Identifier) {
					if (rv.length === 1)
						ret = { symbol: VARREF } as Token;
					else {
						const t = rv.at(-1)!;
						if (t.type !== TokenType.Invoke || t.data as InvokeFlag & InvokeFlag.CALL)
							return !(stack.length = 0);
						operand.push(stack.length);
						t.content = '__ref', t.data = true;
						stack.push(...rv);
						return;
					}
					break;
				}
			// fall through
			case 1:
				if (rv.length === 1 && rv[0].type === TokenType.Number)
					ret.data = '++--?'.includes(op.content) ? rv[0].data : INTEGER;
				break;
			case 0: {
				const lv = stack.splice((l = operand.pop()) ?? 0);
				let s;
				if (l === undefined || !lv.length)
					return !(stack.length = 0);
				if ((s = op.content) === '.' || s === '.=') {
					ret.type = TokenType.String;
					break;
				}
				if (s === ':=') {
					operand.push(stack.length), stack.push(...rv);
					return;
				} else if (['&&', 'and'].includes(s = s.toLowerCase())) {
					if (lv.length === 1 && isFalse(lv[0])) {
						ret = lv[0];
						break;
					}
					operand.push(stack.length);
					stack.push(...rv);
					return;
				} else if (['||', 'or', '??', '??=', ':'].includes(s)) {
					if (lv.length !== 1 || '?:'.includes(s[0]) || !isFalse(lv[0])) {
						ret = {
							type: TokenType.Operator, content: s, op_type: 0, data: [lv, rv]
						} as Token;
						break;
					}
					operand.push(stack.length);
					stack.push(...rv);
					return;
				}
				if (/[<>&|^!~iI]|\/\/|^==?$/.test(s))
					ret.data = INTEGER;
				else if (s === '/' || s === '/=')
					ret.data = FLOAT;
				else if (/[-+*]/.test(s) && lv.length === 1 && rv.length === 1) {
					ret.data = INTEGER;
					for (const v of lv.concat(rv))
						if (v.type !== TokenType.Number) {
							ret.data = undefined;
						} else if (v.data === FLOAT) {
							ret.data = FLOAT; break;
						}
				}
				break;
			}
			default: return !(stack.length = 0);
		}
		operand.push(stack.length), stack.push(ret);
		function isFalse(tk: Token) {
			switch (tk.type) {
				case TokenType.Number:
					return tk.content as unknown == 0 || tk.content.toLowerCase() === 'false';
				case TokenType.String:
					return !tk.ignore && tk.content.slice(1, -1) as unknown == 0;
				default: return false;
			}
		}
	}
	function op_push(tk: Token) {
		const p2 = precedence(tk, false);
		let p1 = op_stack.length ? precedence(op_stack[op_stack.length - 1]) : -1;
		while (p2 <= p1) {
			if (calculate(op_stack.pop()!))
				return true;
			p1 = op_stack.length ? precedence(op_stack[op_stack.length - 1]) : -1;
		}
		if (tk.content === '?') {
			if (!tk.ignore)
				stack.splice(operand[operand.length - 1] ?? 0);
		}
		else
			op_stack.push(tk), !tk.op_type && operand.push(stack.length);
		pre = tk;
	}
	function check_concat() {
		if (isYieldsOperand(pre))
			return op_push(pre = { content: '.', type: TokenType.Operator, op_type: 0 } as Token);
	}
	function skip_operand() {
		let lk = tk;
		stack.splice(operand[operand.length - 1]);
		stack.push({ symbol: ANY } as Token);
		do {
			while (tk) {
				if (tk.type === TokenType.Identifier) {
					lk = tk, tk = tokens[tk.next_token_offset];
					if (!tk || tk.content !== '%' || tk.prefix_is_whitespace)
						break;
				} else if (tk.content === '%' && tk.previous_pair_pos === undefined) {
					lk = tokens[tk.next_pair_pos!], tk = tokens[lk?.next_token_offset];
					if (!tk || tk.type !== TokenType.Identifier || tk.prefix_is_whitespace)
						break;
				} else break;
			}
			if (tk && (tk.content === '[' || tk.content === '(' && !tk.prefix_is_whitespace)) {
				lk = tk, tk = tokens[tk.next_pair_pos!];
				if (!tk) break;
				lk = tk, tk = tokens[tk.next_token_offset];
			}
			if (tk?.type === TokenType.Dot && tk.offset < end)
				lk = tk, tk = tokens[tk.next_token_offset];
			else break;
		} while (tk);
		pre = tk = lk;
	}
	function precedence(tk: Token, in_stack = true) {
		if (tk.type === TokenType.Operator) {
			switch (tk.content.toLowerCase()) {
				case '++':
				case '--':
					return tk.op_type === -1 ? 77 : 82;
				case '||':
				case 'or': return 17;
				case '??': return 10;
				case '&&':
				case 'and': return 21;
				case 'is': return 28;
				case '>':
				case '<':
				case '>=':
				case '<=': return 34;
				case '=':
				case '==':
				case '!=':
				case '!==': return 30;
				case '~=': return 36;
				case '.': return 38;
				case '|': return 42;
				case '^': return 46;
				case '&': return tk.op_type === -1 ? 67 : 50;
				case '<<':
				case '>>':
				case '<<<': return 54;
				case '//': return 62;
				case '+':
				case '-': return tk.op_type === -1 ? 67 : 58;
				case '*':
				case '/': return 62;
				case '**': return 73;
				case 'not': return 25;
				case '!': return 67;
				case '?': return tk.ignore ? 85 : 11;
				case ':': return 11;
				default: return 0;
			}
		}
		if (tk.type === TokenType.Dot)
			return 86;
		if (tk.type === TokenType.Assign)
			return in_stack ? 7 : 99;
		if (tk.type === TokenType.Comma)
			return 6;
		return 0;
	}
}

function decltypeExpr2(lex: Lexer, operand: Token[], _this?: ClassNode, bc_mode = true) {
	const { document, tokens } = lex;
	function decltype(operand: Token[]) {
		let syms: AhkSymbol[] = [], that, t, tt;
		for (const tk of operand) {
			if (tk.symbol) {
				if (tk.symbol.kind === SymbolKind.Property) {
					let prop = tk.symbol as Property;
					const cls = prop.parent as ClassNode;
					if ((prop = cls?.property?.[prop.name.toUpperCase()])) {
						if (!prop.get && ((t = prop).kind !== SymbolKind.Property || (t = prop.call)))
							syms = [t];
						else syms = decltypeReturns(prop, getLexer(cls.uri) ?? lex, cls);
					} else syms = [];
				} else syms = [tk.symbol], tk.symbol.uri ??= lex.uri;
			} else switch (tk.type) {
				case TokenType.Invoke: {
					const r = decltypeInvoke(lex, syms, tk.content.toLowerCase(),
						tk.data as InvokeFlag, tk.paraminfo, that ?? _this, bc_mode);
					syms = 'length' in r ? r : [...r];
					break;
				}
				case TokenType.Identifier: {
					let pos = tk.pos ??= document.positionAt(tk.offset);
					const r = findSymbol(lex, tk.content, SymbolKind.Variable, pos);
					if (!r) { syms = [r === null ? UNSET : ANY]; break; }
					const node = r.node;
					if (node.kind === SymbolKind.Variable) {
						if (r.uri !== lex.uri)
							pos = { line: Infinity, character: 0 };
						syms = decltypeVar(node, getLexer(r.uri) ?? lex, pos, r.scope ?? r.mod, _this);
					} else if (syms = [node], r.this) {
						that = _this ?? r.this as ClassNode;
						can_cache_types = false;
						if (r.this === node)
							syms[0] = that;
						continue;
					}
					break;
				}
				case TokenType.Number:
					syms = [tk.data as AhkSymbol ?? NUMBER];
					break;
				case TokenType.String: syms = [STRING]; break;
				case TokenType.BlockStart:
					if (!(t = tk.data as ClassNode)) break;
					syms = [t], t.uri ??= lex.uri;
					if ((tt = !t.extends && !t.base && t.property?.BASE)) {
						const tps = decltypeReturns(tt, lex, _this), o = t;;
						if (tps.length < 2)
							(t.base = tps[0]) && (t.full = t.base.full ?? '');
						else syms = tps.map(base => ({ ...o, base, full: base.full ?? '' }));
					}
					break;
				case TokenType.BracketStart: {
					const b = tk.paraminfo?.comma?.at(-1) ?? tk.next_token_offset;
					syms = decltypeExpr(lex, tokens[b], tk.next_pair_pos!, _this);
					break;
				}
				case TokenType.Operator: {
					const [l, r] = (tk.data as [Token[], Token[]]).map(decltype);
					let ss = tk.content[0] === '?' ? l.filter(t => t.kind !== SymbolKind.Null) : l;
					ss.push(...r), syms = [...new Set(ss)];
					break;
				}
				default: syms = []; break;
			}
			that = undefined;
		}
		return syms;
	}
	return Object.assign(decltype(operand), { operand });
}

enum InvokeFlag { PROP, CALL, META, OPT_HANDLED = 4 }
export function decltypeInvoke(lex: Lexer, syms: Set<AhkSymbol> | AhkSymbol[], name: string, flag: InvokeFlag, pi?: ParamInfo, _this?: ClassNode, bc_mode = true) {
	const tps = new Set<AhkSymbol>, call = !!(flag & InvokeFlag.CALL);
	name ||= (flag |= InvokeFlag.META, call ? 'call' : '__item');
	let that = _this;
	for (let n of syms) {
		const cls = n as ClassNode;
		that = _this ?? cls;
		switch (n.kind) {
			case 0 as SymbolKind: return tps.has(UNSET) ||
				syms.values().some(t => t.kind === SymbolKind.Null) ? [ANY, UNSET] : [ANY];
			case SymbolKind.Null:
				tps.add(UNSET);
				break;
			case SymbolKind.Class:
				if (call && name === 'call') {
					switch (cls.is_builtin && cls.prototype && cls.full) {
						case 'Class':
							if (ahkVersion >= alpha_3 && pi?.end) {
								const tks = lex.tokens, ofs = [pi.offset, ...pi.comma, pi.end], l = Math.min(2, pi.count);
								let tt;
								for (let i = 0; i < l; tt = undefined) {
									tt = decltypeExpr(lex, tks[tks[ofs[i]].next_token_offset], ofs[++i]);
									if ((tt = tt.filter(t => t.kind === SymbolKind.Class)).length)
										break;
								}
								if (tt) {
									const o = {}, c: ClassNode = {
										full: '', extends: '', name: '', kind: SymbolKind.Class,
										range: ZERO_RANGE, selectionRange: ZERO_RANGE, property: {},
									};
									for (const t of tt) {
										const n = { ...c, $property: o };
										n.prototype = { ...c, property: o };
										if (t.full)
											n.extends = n.prototype.extends = t.full;
										else n.base = t, n.prototype.base = (t as ClassNode).prototype;
										tps.add(n);
									}
									continue;
								}
							}
							break;
						case 'ComObject': {
							const tks = lex.tokens, s = [];
							let tk = tks[tks[(pi?.offset)!]?.next_token_offset];
							if (tk?.type === TokenType.String) {
								s.push(tk.content);
								if ((tk = tks[tk.next_token_offset])?.content === ',') {
									tk = tks[tk.next_token_offset];
									if (tk?.type === TokenType.String)
										s.push(tk.content), tk = tks[tk.next_token_offset];
								}
								if (tk?.content === ')') {
									tps.add({
										kind: SymbolKind.Interface, name: 'ComObject',
										full: `ComObject<${s.join(', ')}>`, generic_types: [s],
										range: ZERO_RANGE, selectionRange: ZERO_RANGE
									} as ClassNode);
									continue;
								}
							}
							break;
						}
						case 'Map':
							if (pi?.end) {
								const tks = lex.tokens, ofs = [pi.offset, ...pi.comma, pi.end];
								const l = ofs.length, s = [];
								for (let i = 0; i < l; i += 2) {
									const p = tks[ofs[i + 1]]?.previous_token;
									if (p?.previous_token?.offset === ofs[i] && p.type === TokenType.String)
										s.push(p.content);
								}
								let r = cls.prototype!;
								if (s.length)
									r = { ...r, generic_types: [s] };
								tps.add(r);
								continue;
							}
							break;
					}
					if (!(n = getClassMember(lex, cls, name, call)!))
						if (!(flag & InvokeFlag.META) && (n = invoke_meta_func(cls)!))
							break;
						else {
							tps.add(flag & InvokeFlag.OPT_HANDLED ? cls : UNSET);
							continue;
						}
					break;
				}
			// fall through
			case SymbolKind.Function:
			case SymbolKind.Method:
				if (call && name === 'call') {
					if (!(n as FuncNode).has_this_param && (n !== that || !(that = undefined)) || (that = undefined, !pi)) {
						if (pi && n.is_builtin && handle_builtin_func(n, pi, true))
							continue;
						else break;
					}
					for (const that of decltypeExpr(lex, lex.findToken(pi.offset + 1), pi.comma[0] ?? pi.end, _this))
						for (const t of decltypeReturns(n, getLexer(n.uri) ?? lex, that as ClassNode))
							tps.add(t);
					continue;
				}
			// fall through
			default:
				if (!(n = getClassMember(lex, cls, name, call)!))
					if (!(flag & InvokeFlag.META) && (n = invoke_meta_func(cls)!))
						break;
					else {
						tps.add(flag & InvokeFlag.OPT_HANDLED ? cls : UNSET);
						continue;
					}
				if (n.kind === SymbolKind.Class) {
					if (n.type_annotations) {
						const tt = decltypeTypeAnnotation(n.type_annotations, lex,
							that, cls.type_params);
						for (const t of call ? decltypeInvoke(lex, tt, '', InvokeFlag.CALL, pi) : tt)
							tps.add(t);
						continue;
					}
					that = n as ClassNode;
					if (call)
						n = getClassMember(lex, n, 'call', true) ?? n;
				}
				if (n.kind !== SymbolKind.Property) {
					if ((n as FuncNode).eval) {
						// if (pi) continue;
						const tt = decltypeReturns(n, getLexer(n.uri) ?? lex, that);
						for (const t of call ? decltypeInvoke(lex, tt, '', InvokeFlag.CALL) : tt)
							tps.add(t);
						continue;
					} else if (call)
						if (pi && n.kind === SymbolKind.Method && handle_builtin_func(n, pi, false))
							continue;
						else break;
					if (!pi)
						tps.add(n);
					else for (const t of decltypeInvoke(lex, [n], '', InvokeFlag.PROP, pi, that))
						tps.add(t);
					continue;
				} else if ((n as FuncNode).eval) {
					let tt = decltypeInvoke(lex, decltypeReturns(n, getLexer(n.uri) ?? lex, that), '', InvokeFlag.CALL);
					if ((n as Property).typed)
						tt = decltypeInvoke(lex, tt, '__value', InvokeFlag.PROP | InvokeFlag.META | InvokeFlag.OPT_HANDLED);
					for (const t of call ? decltypeInvoke(lex, tt, '', flag | InvokeFlag.CALL, pi) : tt)
						tps.add(t);
					continue;
				} else if (call || pi && !(n as Property).get?.params.length) {
					for (const t of decltypeInvoke(lex, decltypeReturns(n, getLexer(n.uri) ?? lex, that),
						'', flag, pi))
						tps.add(t);
					continue;
				}
				break;
			case SymbolKind.Module:
				if (!(flag & InvokeFlag.META) && (n = getClassMember(lex, cls, name, false)!)) {
					let r;
					if (n.kind !== SymbolKind.Variable)
						r = [n];
					else {
						let mod = cls as unknown as Module;
						mod = mod.modules?.find(t => t.uri === n.uri) ?? mod;
						r = decltypeVar(n, getLexer(mod.uri) ?? lex, { line: Infinity, character: 0 }, mod);
					}
					if (call)
						r = decltypeInvoke(getLexer(cls.uri) ?? lex, r, '', InvokeFlag.CALL, pi);
					for (const t of r)
						tps.add(t);
				}
				continue;
		}
		for (const t of decltypeReturns(n, getLexer(n.uri) ?? lex, that, bc_mode))
			tps.add(t);
	}
	return tps;
	function invoke_meta_func(_this: ClassNode) {
		const n = getClassMember(lex, _this, call ? '__call' : '__get', call);
		if (!n) return;
		if (n.kind === SymbolKind.Method && !(n as FuncNode).eval)
			return n;
		const syms = n.kind === SymbolKind.Class ? [n] : !n.children ?
			decltypeReturns(n, getLexer(n.uri) ?? lex, that) : undefined;
		if (!syms?.length)
			return;
		for (const t of decltypeInvoke(lex, syms, '', InvokeFlag.CALL, pi))
			tps.add(t);
	}
	function handle_builtin_func(fn: AhkSymbol, pi: ParamInfo, with_this: boolean) {
		let m;
		if (fn.kind === SymbolKind.Function) {
			switch (fn.name) {
				case 'ComCall': m = 2;
				// fall through
				case 'DllCall': {
					let { count, miss } = pi;
					for (miss = [...miss]; miss.pop() === --count;);
					if (++count < (m ??= 1)) return true;
					m = (count - m) % 2;
					if (!m)
						tps.add(INTEGER);
					else if ((m = getParamBounds(lex, pi, count))) {
						if (m[0].type === TokenType.String && m[0].next_token_offset === m[1]) {
							switch (escape_str(m[0].content).toLowerCase()) {
								case 'astr': case 'str': case 'wstr': tps.add(STRING); break;
								case 'double': case 'float': tps.add(FLOAT); break;
								default: tps.add(INTEGER); break;
							}
						} else if (pi.end) {
							for (const tt of decltypeInvoke(lex,
								decltypeExpr(lex, ...m).flatMap(t => (t as ClassNode).prototype ?? []),
								'__value', InvokeFlag.PROP | InvokeFlag.META | InvokeFlag.OPT_HANDLED))
								tps.add(tt);
						}
					}
					return true;
				}
			}
		} else if (fn.parent) {
			switch (`${fn.parent.name}${fn.static ? '.' : '#'}${fn.name}`) {
				case 'Gui#Add': {
					m = getParamBounds(lex, pi, with_this ? 2 : 1);
					if (m?.[0].type !== TokenType.String || m[0].next_token_offset !== m[1])
						return false;
					fn = (fn.parent as ClassNode).property?.[`ADD${escape_str(m[0].content).toUpperCase()}`];
					if (fn?.kind !== SymbolKind.Method || !fn.is_builtin) return false;
					for (const t of decltypeReturns(fn, getLexer(fn.uri) ?? lex, that, bc_mode))
						tps.add(t);
					return true;
				}
			}
		}
		return false;
	}
}

function decltypeByref(sym: Variable, lex: Lexer, _this?: ClassNode) {
	const nk = lex.tokens[lex.tokens[lex.document.offsetAt(sym.selectionRange.start)]?.next_token_offset];
	const types: AhkSymbol[] = [];
	let pi;
	switch (nk?.type) {
		case TokenType.Comma:
			pi = nk.paraminfo;
			if (pi) break;
			return;
		case TokenType.BracketEnd:
			pi = lex.tokens[nk.previous_pair_pos!]?.previous_token?.callsite?.paraminfo;
			if (pi && nk.offset <= pi.end!) break;
			return;
		default:
			if (nk && isContinuousLine(nk.previous_token ?? EMPTY_TOKEN, nk))
				return;
	}
	const res = getCallInfo(lex, sym.selectionRange.start, pi);
	if (!res || res.index < 0)
		return;
	const { pos, index, kind } = res;
	const context = lex.getContext(pos);
	const tps = decltypeExpr(lex, context.token, context.range.end, _this);
	if (!tps.length)
		return;
	if (tps[0] === ANY)
		return [ANY];
	let iscall = true;
	let prop = context.text ? '' : context.word.toLowerCase();
	if (kind === SymbolKind.Property)
		prop ||= '__item', iscall = false;
	else prop ||= 'call';
	for (const it of tps)
		if (resolve(it, prop))
			return [ANY];
	if (!types.length) return;
	return types;
	function resolve(it: AhkSymbol, prop: string, needthis = 0) {
		switch (it.kind) {
			case SymbolKind.Method:
				needthis++;
			// fall through
			case SymbolKind.Function:
				if (!iscall || prop !== 'call')
					break;
			// fall through
			case SymbolKind.Property: {
				const param = (it as FuncNode).params?.[index - needthis];
				let annotations;
				if (!param || !(annotations = param.type_annotations))
					break;
				for (const t of annotations) {
					if (t === VARREF)
						return true;
					if ((t as AhkSymbol).data !== VARREF)
						continue;
					types.push(...decltypeTypeAnnotation((t as ClassNode).generic_types?.[0] ?? [], lex,
						_this, getDeclareClass(lex, _this)?.type_params));
				}
				break;
			}
			case SymbolKind.Class: {
				let n = getClassMember(lex, it, prop, iscall);
				const cls = it as ClassNode;
				if (!n)
					break;
				if (iscall) {
					if (n.kind === SymbolKind.Class)
						n = getClassConstructor(n as ClassNode)?.node;
					else if ((n as FuncNode).construct !== undefined)
						n = getClassMember(lex, cls.prototype!, (n as FuncNode).construct || '__new', true) ?? n;
					else if (n.kind === SymbolKind.Property || (n as FuncNode).eval) {
						let tps: AhkSymbol[] | Set<AhkSymbol> = decltypeReturns(n, getLexer(n.uri) ?? lex, cls);
						if (n.kind === SymbolKind.Property && (n as FuncNode).eval)
							tps = decltypeInvoke(lex, tps, '', InvokeFlag.CALL);
						tps.forEach(it => resolve(it, 'call', -1));
						return;
					}
					if (n?.kind === SymbolKind.Method)
						resolve(n, 'call', -1);
					return;
				} else if (n.kind === SymbolKind.Class)
					n = getClassMember(lex, n, '__item', false);
				else if (n.kind !== SymbolKind.Property)
					return;
				else if (!(n as FuncNode).params) {
					for (let t of decltypeReturns(n, getLexer(n.uri) ?? lex, cls))
						(t = getClassMember(lex, t, '__item', false)!) &&
							resolve(t, '');
					return;
				}
				n && resolve(n, '');
			}
		}
		return;
	}
}

function decltypeVar(sym: Variable, lex: Lexer, pos: Position, scope?: AhkSymbol, _this?: ClassNode): AhkSymbol[] {
	const name = sym.name.toUpperCase();
	let ts: AhkSymbol[] | undefined, t, var_with_type;
	if (sym.from !== undefined) {
		t = resolveVarAlias(sym);
		if (t.kind !== SymbolKind.Variable)
			return [t];
		t.type_annotations && (var_with_type = t as Variable);
	}
	var_with_type ??= sym.type_annotations ? sym : undefined;
	if (!var_with_type && (!scope || scope.kind === SymbolKind.Module))
		for (const m of getAllModules(lex, scope as Module))
			if ((t = m.declaration?.[name])?.type_annotations) {
				var_with_type = t as Variable;
				break;
			}
	if (var_with_type) {
		ts = decltypeReturns(var_with_type, lex, _this);
		if (var_with_type.is_param && var_with_type.pass_by_ref) {
			const tt = new Set<AhkSymbol>;
			for (const t of ts) {
				if (t === VARREF)
					return [ANY];
				if (t.data === VARREF)
					decltypeTypeAnnotation((t as ClassNode).generic_types?.[1] ?? [ANY], lex, _this, undefined, tt);
				else tt.add(t);
			}
			ts = [...tt];
		}
		return maybe_any(ts);
	}
	let ref, bc_mode = scope?.bc_mode ?? (scope as Module)?.bc_mode_def ?? lex.bc_mode ?? lex.bc_mode_def;
	t = undefined;
	for (const it of (scope ?? lex).children as Variable[] ?? [])
		if (name === it.name.toUpperCase()) {
			if (it.kind === SymbolKind.Variable) {
				if (it.range.end.line > pos.line || (it.range.end.line === pos.line && it.range.end.character > pos.character))
					break;
				if (it.returns || it.cached_types || it.type_annotations)
					sym = ref = it;
				else if (it.pass_by_ref)
					ref = it;
			} else return [it];
		}
	if (sym.for_index !== undefined) {
		const tps = decltypeReturns(sym.data as AhkSymbol, lex, _this);
		ts = [];
		for (const it of tps)
			if (resolve(it))
				return [ANY];
		function resolve(it: AhkSymbol, invoke_enum = true) {
			let needthis = 0, cls: ClassNode | undefined;
			switch (it.kind) {
				case SymbolKind.Class: {
					const bases: ClassNode[] = [];
					if (invoke_enum && (t = getClassMember(lex, it, '__enum', true, bases))) {
						if (t.kind !== SymbolKind.Method)
							break;
						for (const tp of decltypeReturns(t, getLexer(t.uri) ?? lex, it as ClassNode))
							resolve(tp, false);
						break;
					} else if ((t = getClassMember(lex, it, 'call', true, bases))?.kind === SymbolKind.Method)
						needthis = -1, cls = it as ClassNode, it = t!;
					else break;
				}
				// fall through
				case SymbolKind.Method:
					needthis++;
				// fall through
				case SymbolKind.Function: {
					const param = (it as FuncNode).params?.[sym.for_index! - needthis];
					let annotations;
					if (!param || !(annotations = param.type_annotations))
						break;
					for (const t of annotations) {
						if (t === VARREF)
							return true;
						if ((t as AhkSymbol).data !== VARREF)
							continue;
						ts!.push(...decltypeTypeAnnotation((t as ClassNode).generic_types?.[0] ?? [], lex,
							cls, getDeclareClass(lex, cls)?.type_params));
					}
					break;
				}
				case 0 as SymbolKind: return true;
			}
		}
	} else if (ref?.pass_by_ref && !ref.is_param)
		ts = decltypeByref(ref, lex, _this);
	ts ??= decltypeReturns(sym, lex, _this, bc_mode);
	if (ts.length)
		return maybe_any([...new Set(ts)]);
	if (sym.assigned)
		return ts.push(ANY), sym.defaultVal === null && ts.push(UNSET), ts;
	return [UNSET];
}

function decltypeTypeAnnotation(annotations: (string | AhkSymbol)[], lex: Lexer, _this?: ClassNode,
	type_params?: Record<string, AhkSymbol>, tps = new Set<AhkSymbol>) {
	resolveCachedTypes([...new Set(annotations.map(literal2Sym))],
		tps, lex, _this, type_params);
	return [...tps];
}

function literal2Sym(tp: string | AhkSymbol) {
	if (typeof tp === 'object')
		return tp;
	const is_typeof = tp.startsWith('typeof ');
	if (is_typeof)
		tp = tp.substring(7);
	if ('\'"'.includes(tp[0]))
		return STRING;
	else if (/^[-+]?(\d+$|0[xX])/.test(tp))
		return INTEGER;
	else if (/^[-+]?\d+[.eE]/.test(tp))
		return FLOAT;
	return `${is_typeof ? 'typeof ' : ''}${tp}`;
}

export function decltypeReturns(sym: AhkSymbol, lex: Lexer, _this?: ClassNode, bc_mode = true): AhkSymbol[] {
	let types: Set<AhkSymbol> | undefined, ct = sym.cached_types;
	switch (ct) {
		case null: {
			const m = sym.cached_types_map!;
			if (!(ct = m.get((_this ??= get_this()) ?? UNSET))) {
				bc_mode = (sym as FuncNode).bc_mode ?? bc_mode;
				types = new Set(sym.cached_exprs!.map(r => decltypeExpr2(lex, r, _this, bc_mode)).flat());
				sym.implicit_return && types.add(sym.implicit_return);
				types.has(UNSET) && types.delete(BLANK);
				m.set(_this ?? UNSET, ct = maybe_any([...types]));
			}
			return ct as AhkSymbol[];
		}
		case undefined: {
			resolveFuncType(sym as FuncNode, lex);
			const annotations = sym.type_annotations;
			if (!annotations) break;
			types = new Set;
			for (const tp of annotations)
				types.add(literal2Sym(tp) as unknown as AhkSymbol);
			if (types.has(ANY))
				return sym.cached_types = maybe_any([...types]);
			sym.cached_types = ct = [...types];
		}
		// fall through
		default:
			if (ct.resolved) {
				if (bc_mode && sym.is_builtin) {
					const i = ct.indexOf(sym.implicit_return!);
					if (i !== -1)
						ct = ct.with(i, VOID);
				}
				return ct as AhkSymbol[];
			}
			_this ??= get_this();
			resolveCachedTypes(ct, types = new Set, lex, _this, _this && (sym.parent as ClassNode)?.type_params);
			if (bc_mode && sym.is_builtin && types.delete(sym.implicit_return!))
				return [...types.add(VOID)];
			return [...types];
	}

	if (!lex || !sym.returns)
		return [];

	const rr = [], oc = can_cache_types;
	sym.cached_types = [ANY], bc_mode = (sym as FuncNode).bc_mode ?? bc_mode;
	_this ??= get_this(), can_cache_types = true;
	for (let i = 0, r = sym.returns, l = r.length; i < l; i += 2)
		rr.push(decltypeExpr(lex, lex.findToken(r[i], true), r[i + 1], _this, bc_mode));
	let tps: AhkSymbol[] & { resolved?: boolean } = rr.flat();
	types = new Set(tps);
	sym.implicit_return && types.add(sym.implicit_return);
	types.has(UNSET) && types.delete(BLANK);
	tps = maybe_any([...types]);
	if (can_cache_types)
		return can_cache_types = oc, tps.resolved = true, sym.cached_types = tps;
	if ((sym as FuncNode).has_this_param)
		can_cache_types = oc;
	else can_cache_types &&= oc;
	sym.cached_types = null;
	(sym.cached_types_map = new WeakMap).set(_this ?? UNSET, tps);
	sym.cached_exprs = rr.map(r => r.operand!);
	return tps;
	function get_this() {
		if (!(sym as FuncNode).has_this_param)
			return;
		let t = sym.parent;
		if (t?.kind === SymbolKind.Property)
			t = t.parent;
		return t as ClassNode;
	}
}

export function generateTypeAnnotation(sym: AhkSymbol, lex?: Lexer, _this?: ClassNode) {
	return joinTypes((sym.type_annotations || decltypeReturns(sym, getLexer(sym.uri) ?? lex, _this)));
}

export function joinTypes(tps?: Array<string | AhkSymbol> | false) {
	if (!tps) return '';
	let ts = [...new Set(tps.map(s => typeof s === 'string' ? s : typeNaming(s)))];
	const t = ts.pop();
	if (!t) return '';
	(ts = ts.map(s => s.includes('=>') && !'"\''.includes(s[0]) ? `(${s})` : s)).push(t);
	return ts.join(' | ');
}

function resolveCachedTypes(tps: (string | AhkSymbol)[] & { resolved?: boolean }, resolved_types: Set<AhkSymbol>, lex: Lexer,
	_this?: ClassNode, type_params?: Record<string, AhkSymbol>) {
	let re: RegExp | false, i = -1, is_this, is_typeof, t, param, update, resolved = true;
	for (let tp of tps) {
		if (i++, typeof tp === 'string') {
			(is_typeof = tp.startsWith('typeof ')) && (tp = tp.substring(7));
			if ((param = type_params?.[tp.toUpperCase()]))
				decltypeTypeAnnotation(_this!.generic_types?.[param.data as number] ?? (param.type_annotations || []),
					Lexer.curr ?? lex, _this, type_params, resolved_types), resolved = false;
			else if ((t = (is_this = tp === 'this') && _this || findSymbol(lex, tp)?.node as ClassNode))
				if (t.kind === SymbolKind.TypeParameter)
					update = true, tps[i] = '', tps.push(...decltypeTypeAnnotation(t.type_annotations || [], lex));
				else if (t.kind !== SymbolKind.Variable)
					resolved_types.add(t = !is_typeof && t.prototype || t), is_this ? (resolved = false) : (tps[i] = t);
		} else if (tp.kind === SymbolKind.TypeParameter)
			update = true, tps[i] = '', tps.push(...decltypeTypeAnnotation(tp.type_annotations || [], lex));
		else
			resolved_types.add(resolve_generic_type(tp as ClassNode));
	}
	tps.resolved ??= resolved;
	if (update)
		tps.push(...new Set(tps.splice(0).filter(Boolean)));

	function resolve_generic_type(cls: ClassNode): AhkSymbol {
		let generic_types = cls.generic_types;
		if (!generic_types)
			return cls;
		re ??= make_re();
		if (!re || !re.test(cls.full))
			return cls;
		resolved = false;
		generic_types = generic_types.map(gt => gt.flatMap(tp => {
			if (typeof tp === 'object')
				return [resolve_generic_type(tp as ClassNode)];
			if ((param = type_params?.[tp.toUpperCase()]))
				return _this!.generic_types?.[param.data as number] ?? (param.type_annotations || []);
			if (tp === 'this')
				return _this ? [_this.prototype ?? _this] : [];
			if (tp === 'typeof this')
				return _this ? [_this] : [];
			return [tp];
		}));
		if (!generic_types.length)
			generic_types = undefined;
		cls = {
			...cls, generic_types,
			full: cls.full.replace(/<.+/, !generic_types ? '' :
				`<${generic_types.map(t => joinTypes(t)).join(', ')}>`)
		} as ClassNode;
		if (cls.prototype)
			cls.prototype = { ...cls.prototype, generic_types, full: cls.full };
		return cls;
	}

	function make_re() {
		let p = Object.keys(type_params ?? {});
		_this && p.push('this');
		if (!p.length)
			return false;
		return new RegExp(`[< ](${p.join('|')})[,>]`);
	}
}

export function resolveFuncType(fn: FuncNode, lex: Lexer) {
	if (fn.$type === null || fn.type_annotations !== undefined) return;
	let tp;
	tp = fn.$type, fn.$type = null;
	tp = tp ? resolveTypeAnnotation(tp) : get_type_from_caller();
	if (!tp) return;
	const tps = decltypeTypeAnnotation(tp, lex);
	tp = undefined;
	for (const t of tps)
		if (t.kind === SymbolKind.Function && t !== (tp ??= t as FuncNode))
			return;
	if (!tp) return;
	fn.type_annotations = tp.type_annotations;
	fn.params.forEach((v, i) => v.type_annotations ??= tp.params[i]?.type_annotations);
	function get_type_from_caller() {
		let t, ci;
		if (!(t = fn.caller)) return;
		if (!(ci = getCallInfo(lex, fn.selectionRange.start, t))) return;
		const r = findSymbols(lex, lex.getContext(ci.pos));
		if (r?.length !== 1) return;
		const { node, uri } = r[0], f = node as FuncNode;
		if (!f.params) return;
		if (node.kind === SymbolKind.Method && ci.kind === SymbolKind.Function)
			ci.index--;
		(t = getLexer(uri)) && resolveFuncType(f, t);
		return f.params[ci.index]?.type_annotations;
	}
}

export function resolveTypeAnnotation(annotation?: string) {
	if (annotation) {
		const lex = new Lexer(TextDocument.create('', 'ahk2', 0, `$:${annotation}`), undefined, -1);
		lex.parseScript();
		return lex.declaration.$?.type_annotations ?? false;
	}
	return false;
}

export function typeNaming(sym: AhkSymbol) {
	let s;
	switch (sym.kind) {
		case SymbolKind.Interface:
			return (sym as ClassNode).full;
		case SymbolKind.Class:
			s = sym as ClassNode;
			if (s.prototype)
				return s.full ? `typeof ${s.full}` : 'Class';
			return s.full || 'Object';
		case SymbolKind.Function: {
			if (sym.name) {
				let s = sym;
				const ps = [sym], names = [sym.name];
				while ((s.parent as FuncNode)?.params)
					ps.push(s = s.parent!), names.push(s.name);
				if (!names.includes('') && s.kind !== SymbolKind.Property) {
					if (s.kind !== SymbolKind.Function)
						names.splice(-1, 1, typeNaming(s));
					return names.reverse().join('~');
				}
			}
			const fn = sym as FuncNode;
			s = fn.full.replace(/^[^()]+/, '');
			if (s.length === fn.param_def_len) {
				if (fn.params.some(param => param.range_offset))
					s = `(${fn.params.map(param => `${param.pass_by_ref ? '&' : ''}${param.name}${param.defaultVal === null || param.range_offset ?
						'?' : param.defaultVal ? ` := ${param.defaultVal}` : param.arr ? '*' : ''}`).join(', ')})`;
				s += ` => ${generateTypeAnnotation(sym) || 'void'}`;
			}
			return s;
		}
		case SymbolKind.String:
		case SymbolKind.Number:
			return (sym.data as string | number ?? sym.name).toString();
		case 0 as SymbolKind:
			return 'Any';
		case SymbolKind.Null:
			return sym.name || 'unset';
		case SymbolKind.Method:
		case SymbolKind.Property:
			if ((s = (sym as FuncNode).full?.match(/^\((.+?)\)/)?.[1]))
				return `${s}${sym.static ? '.' : '#'}${sym.name}`;
		// fall through
		default: return 'unknown';
	}
}
//#endregion

export function findClass(lex: Lexer, name: string, pos?: Position, uri?: string) {
	const arr = name.toUpperCase().split('.');
	let n = arr.shift()!;
	let cls = (uri ? getLexer(uri)?.declaration[n] : findSymbol(lex, n, undefined, pos)?.node) as ClassNode;
	if (!uri && cls?.kind === SymbolKind.Variable)
		cls = resolveVarAlias(cls) as ClassNode;
	if (!cls?.property || cls.def === false)
		return;
	uri ??= cls.uri;
	for (n of arr)
		if (!(cls = getClassOwnProp(lex, cls, n) as ClassNode))
			return;
	return cls.uri ??= uri, cls;
}

function maybe_any(tps: AhkSymbol[]) {
	let a, b;
	for (const t of tps)
		if (t === ANY ? (a = t, b) : t.kind === SymbolKind.Null && (b ??= t, a))
			return [ANY, b!];
	return a ? [a] : tps;
}

export function findSymbol(lex: Lexer, fullname: string, kind?: SymbolKind, pos?: Position) {
	const names = fullname.toUpperCase().split(/[.#~]/), l = names.length - 1;
	let name = names.shift()!, notdef = true, uri, t;
	let res = lex.findSymbol(name, kind, pos);
	if (res === null)
		return null;
	const scope = res?.scope;
	if (!res?.node || res.scope_type === ScopeType.MaybeGlobal)
		res = find_include_symbol(name, res?.mod) ?? res;
	else if (res.scope_type && res.node.kind === SymbolKind.Variable && (res.node as Variable).from === undefined) {
		t = find_include_symbol(name, res.mod, !res.node.def);
		if (t && (t.scope_type === ScopeType.ImplicitImport ||
			t.node.kind !== SymbolKind.Variable ||
			(t.node as Variable).from !== undefined ||
			t.node.def && !res.node.def))
			res = t;
	}
	if (!res?.node) res = undefined;
	if (kind === SymbolKind.Field)
		return res;
	if ((!res || res.scope_type !== ScopeType.ImplicitImport && res.node.kind === SymbolKind.Variable &&
		(res.node as Variable).from === undefined && ((notdef = !res.node.def) || res.scope_type && ahkVersion < alpha_3 + 8)) &&
		(t = find_builtin_symbol(name)))
		res = { uri: t.uri!, node: t, scope_type: ScopeType.ImplicitImport };
	else if (scope)
		scope.uri ??= (res!.mod ?? lex).uri, res!.scope = scope;
	if (!res)
		return;
	let p = name.length, parent: AhkSymbol | undefined, node: typeof parent = res.node;
	node.uri ??= res.uri;
	for (name of names) {
		switch (fullname[p]) {
			default: return;
			case '#': if (!(node = (node as ClassNode).prototype)) return;
			// fall through
			case '.':
				if (!(node = getClassOwnProp(lex, parent = node as ClassNode, name)))
					return;
				break;
			case '~':
				if (!(node = (parent = node as FuncNode).declaration?.[name]))
					return;
				node.uri ??= parent.uri;
		}
		p += name.length + 1;
	}
	if (l) {
		if (kind === SymbolKind.Method && (t = (node as Property).call))
			t.uri ??= node.uri, node = t;
		res = { node, uri: node.uri!, parent };
	}
	return res;
	function find_builtin_symbol(name: string) {
		if ((t = ahkVars[name]))
			return t;
		for (const l of builtinLexs)
			if ((t = l.typedef[name]))
				return t.uri ??= l.uri, t;
		if (notdef && !l)
			if ((t = ahkWinapi?.declaration[name]))
				return t.uri ??= ahkWinapi.uri, t;
	}
	function find_include_symbol(name: string, mod?: Module, allow_implicit = true) {
		const mods = getAllModules(lex, mod);
		let ret, t;
		name = name.toUpperCase();
		for (mod of mods) {
			if ((t = findSymbol2(mod, name, kind)))
				if (t.node.kind !== SymbolKind.Variable || (t.node as Variable).from !== undefined)
					return t;
				else if (!ret || t.node.def && !ret.node.def)
					ret = t;
		}
		if (allow_implicit && ret?.node?.def === undefined && (t = getImplicitImport(mods, name, scope)))
			return { ...t, uri: t.node.uri!, scope_type: ScopeType.ImplicitImport };
		return ret;
	}
}

function findSymbol2(mod: Module, name: string, kind?: SymbolKind) {
	if (kind === SymbolKind.Field) {
		let lex, data;
		if (!mod.labels || !(lex = getLexer(mod.uri)))
			return;
		const tokens = lex.tokens;
		for (const node of mod.labels?.[name.endsWith(':') ? name.slice(0, -1) : name] ?? []) {
			if (!node.def) return;
			if ((data = node.data as number ?? -1) === -1 || data < -1 &&
				(!(data = tokens[tokens[data].next_pair_pos!]?.offset) || -1 < data))
				return { node, uri: lex.uri, mod };
		}
		return;
	}
	if (mod instanceof Lexer)
		return mod.findSymbol(name, kind);
	const node = mod.declaration[name];
	return node && { mod, node, uri: node.uri!, scope_type: ScopeType.Global };
}

export function findSymbols(lex: Lexer, context: Context) {
	const { text, word, range, kind, token, usage } = context;
	let t;
	t = context.symbol;
	if (t?.parent && !t.children) // kind === SymbolKind.Property
		if ((t = getClassMember(lex, t.parent, t.name, t.def === false ? false : null)))
			return [{ node: t, uri: t.uri ?? lex.uri, parent: context.symbol!.parent }];
	if ((t = token.as) !== undefined) {
		if (!t)
			return;
		return [{ node: t = resolveVarAlias(t), uri: t.uri!, }];
	}
	if (text)
		return (t = findSymbol(lex, text, kind, range.end)) && [t];
	const syms = [], ismethod = kind === SymbolKind.Method || usage === USAGE.Write && null;
	const tps = decltypeExpr(lex, token, range.end);
	if (!word && tps.length) {
		for (const node of tps)
			syms.push({ node, uri: node.uri! });
		return syms;
	}
	for (const tp of tps) {
		const scope_type = tp.kind === SymbolKind.Module ? ScopeType.Global : undefined;
		if ((t = getClassMember(lex, tp, word, ismethod)))
			syms.push({ node: t, uri: t.uri!, scope_type, parent: tp });
	}
	if (syms.length)
		return syms;
}

function getParamBounds(lex: Lexer, pi: ParamInfo, index: number) {
	const { tokens } = lex;
	let s, e;
	if (index === 1)
		s = pi.offset;
	else if (!(s = pi.comma[index - 2]))
		return;
	s = tokens[tokens[s]?.next_token_offset];
	e = pi.comma[index - 1] ?? pi.end ?? Infinity;
	if (!s?.type || s.offset === e || s.next_token_offset === -1) return;
	return [s, e] as const;
}

export function getCallInfo(lex: Lexer, position: Position, pi?: ParamInfo) {
	let pos: Position, index: number, kind: SymbolKind, pt: Token | undefined;
	const tokens = lex.tokens, offset = lex.document.offsetAt(position);
	function get(pi: ParamInfo) {
		const tk = tokens[pi.offset];
		pos = lex.document.positionAt(pi.offset);
		if (tk.type === TokenType.Identifier) {
			if (pt && position.line > lex.document.positionAt(pt.offset + pt.length).line && !isContinuousLine(pt, EMPTY_TOKEN))
				return;
			index = offset > pi.offset + tk.content.length ? 0 : -1;
		} else {
			const prev = tk.previous_token ?? EMPTY_TOKEN;
			if (prev.symbol || prev.ignore)
				return null;
			if ((index = 0, tk.content === '[')) {
				if (tk.topofline === 1 || !isYieldsOperand(tk.previous_token!))
					return;
				kind = SymbolKind.Property;
			} else if (tk.prefix_is_whitespace || !isYieldsOperand(prev))
				return;
		}
		if (index !== -1)
			for (const c of pi.comma)
				if (offset > c) ++index; else break;
		kind ??= pi.method ? SymbolKind.Method : SymbolKind.Function;
		return { name: pi.name ?? '', pos, index, kind, count: pi.count, pi };
	}
	if (pi)
		return get(pi);
	let tk: Token | undefined = lex.findToken(offset), nk = pt = tk.previous_token;
	if (offset <= tk.offset && !(tk = nk))
		return;
	if (tk.callsite && offset > tk.offset + tk.length && position.line <= tk.callsite.range.end.line)
		return get(tk.paraminfo!);
	if (tk.topofline > 0)
		return;
	while (tk.topofline <= 0) {
		switch (tk.type) {
			case TokenType.BlockEnd:
				tk = tokens[tk.previous_pair_pos!];
				break;
			case TokenType.BracketEnd:
				tk = tokens[(nk = tk).previous_pair_pos!];
				tk = tk?.previous_token;
				break;
			case TokenType.BracketStart:
			case TokenType.Comma:
				if ((nk = tk, tk.paraminfo))
					return get(tk.paraminfo);
				break;
			case TokenType.Operator:
				if (tk.content === '%' && !tk.next_pair_pos)
					tk = tokens[tk.previous_pair_pos!];
			// fall through
			default: break;
		}
		if (!(tk = tk?.previous_token))
			break;
		if (tk.callsite && tk.paraminfo)
			return get(tk.paraminfo);
	}
}

export function getClassBase(node: AhkSymbol, lex?: Lexer) {
	let iscls = false, uri, base, pos, ll, name: string, cls: ClassNode;
	switch (node.kind) {
		case SymbolKind.Method:
		case SymbolKind.Function: name = 'FUNC'; break;
		case SymbolKind.Number: name = node.name.toUpperCase(); break;
		case SymbolKind.String: name = 'STRING'; break;
		case SymbolKind.Module: name = 'ANY'; break;
		default: if (!(node as ClassNode).property) return;
		// fall through
		case SymbolKind.Class:
			cls = node as ClassNode;
			if ((base = cls.base))
				return base;
			if ((ll = getLexer(cls.uri)))
				pos = cls.selectionRange.start;
			else if (!cls.is_builtin && !(ll = lex))
				return;
			iscls = !!cls.prototype, name = cls.extends;
			uri = cls.extendsuri;
			if (!name) {
				if ((cls.full || cls.name).toLowerCase() === 'any')
					if (iscls)
						iscls = false, name = 'CLASS';
					else return;
				else name = 'OBJECT';
			} else name = name.toUpperCase();
			break;
	}
	if (!ll)
		return (ahkVars[name] as ClassNode)?.prototype;
	cls = findClass(ll, name, pos, uri)!;
	return iscls ? cls : cls?.prototype;
}

export function getClassConstructor(cls: ClassNode, lex?: Lexer) {
	let node, is_constructor;
	lex ??= getLexer(cls.uri);
	do {
		node = getClassMember(lex, cls, 'call', true);
	} while (node?.kind === SymbolKind.Class && (cls = node as ClassNode));
	if ((node as FuncNode)?.construct !== undefined && cls.prototype) {
		const f = getClassMember(lex, cls.prototype, (node as FuncNode).construct || '__new', true);
		if (f)
			node = f, cls = cls.prototype, is_constructor = true;
	}
	if (node?.kind === SymbolKind.Method)
		return { node: node as FuncNode, cls, is_constructor };
}

export function getClassMember(lex: Lexer, node: AhkSymbol, name: string, ismethod: boolean | null, bases?: (ClassNode | null)[]): AhkSymbol | undefined {
	let prop, method, sym, t, i = 0, cls = node as ClassNode;
	name = name.toUpperCase();
	if (node.kind === SymbolKind.Module) {
		return getModuleMember(node as Module, name) ?? (
			(t = (cls = ahkVars.ANY as ClassNode)?.$property?.[name]) && (t.uri ??= cls.uri, t));
	}
	const _bases = bases ??= [];
	while (true) {
		if (i === _bases.length) {
			if (_bases.includes(cls))
				break;
			_bases.push(cls);
		}
		if ((sym = cls.property?.[name])) {
			if (ismethod) { // call
				if (sym.kind === SymbolKind.Method)
					return sym.uri ??= cls.uri, sym;
				if ((t = sym).kind === SymbolKind.Class || (t = (sym as Property).call))
					return t.uri ??= cls.uri, t;
				if (!sym.children)
					prop?.decl || (prop = (sym.uri ??= cls.uri, sym));
				else if ((sym as Property).get)
					method ??= (sym.uri ??= cls.uri, sym);
			} else if (ismethod === null) { // set
				if ((sym as Property).set)
					return sym.uri ??= cls.uri, sym;
				if (!sym.children)
					prop?.decl || (prop = (sym.uri ??= cls.uri, sym));
				else method ??= (sym.uri ??= cls.uri, sym);
			} else if ((sym as Property).get || sym.kind === SymbolKind.Class)
				return sym.uri ??= cls.uri, sym;
			else if (!sym.children)
				prop?.decl || (prop = (sym.uri ??= cls.uri, sym));
			else if (sym.kind === SymbolKind.Method || (sym = (sym as Property).call))
				method ??= (sym.uri ??= cls.uri, sym);
		}

		if ((t = _bases[++i]) === null)
			break;
		if (!(cls = t ?? getClassBase(cls, lex))) {
			_bases.push(null);
			break;
		}
	}
	if (ismethod === false)
		return prop ?? method;
	return method ?? prop;
}

export function getClassMembers(lex: Lexer, node: AhkSymbol, bases?: ClassNode[]): Record<string, AhkSymbol> {
	let cls = node as ClassNode;
	const _bases = bases ?? [], properties = [];
	if (node.kind === SymbolKind.Module) {
		const o = Object.fromEntries(getModuleMembers(node as Module, AccessType.All).entries());
		const p = (ahkVars.ANY as ClassNode)?.$property;
		for (const n in p)
			o[n] ??= p[n];
		return o;
	}
	while (cls && !_bases.includes(cls))
		_bases.push(cls), properties.push(cls.property), cls = getClassBase(cls, lex) as ClassNode;
	if (!bases) for (let t; (cls = _bases.pop()!); t = cls.checkmember ??= t);
	return Object.assign({}, ...properties.reverse());
}

export function getClassOwnProp(lex: Lexer, cls: ClassNode, name: string) {
	const bases: ClassNode[] = [];
	let t;
	do {
		if ((t = cls.property?.[name]))
			return t.uri ??= cls.uri, t;
	} while ((cls = ((t = cls.extends?.toLowerCase()) && [t, `(${t}) prototype`].includes(cls.full.toLowerCase()) &&
		!bases.includes(cls) && bases.push(cls) ? getClassBase(cls, lex) as ClassNode : undefined)!));
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function getClassOwnProps(doc: Lexer, node: AhkSymbol) {
	const cls = node as ClassNode;
	if (!cls.extends || cls.extends.toLowerCase() !== cls.full.toLowerCase())
		return cls.property ?? {};
	let ex = findClass(doc, cls.extends, cls.selectionRange.start, cls.extendsuri);
	!cls.prototype && (ex = ex?.prototype);
	return { ...ex?.property, ...cls.property };
}

function getDeclareClass(lex: Lexer, cls?: ClassNode): ClassNode | undefined {
	if (!cls || cls.children)
		return cls;
	const t = findSymbol(lex, cls.full.replace(/<.+/, ''))?.node as ClassNode;
	if (t?.prototype)
		return t;
}

enum AccessType { Explicit = 1, Implicit, All, Export }
function getModuleMember(mod: Module, name: string, type = AccessType.All, cache = new Map<string, AhkSymbol | null>()): AhkSymbol | undefined {
	const u = mod.uri || mod.name.toUpperCase();
	let mods, unset, t, r = cache.get(u);
	if (r !== undefined)
		return r ?? undefined;
	cache.set(u, null);
	if (type & AccessType.Explicit) {
		const get = (type & AccessType.Export) && ahkVersion < alpha_31 ?
			(m: Module) => m.export : (m: Module) => m.declaration;
		let vv, decl, def;
		for (const m of mods = mod.modules ?? [mod]) {
			if ((t = get(m)?.[name]))
				if (t.kind !== SymbolKind.Variable)
					return cache.set(u, t), t;
				else if ((t as Variable).from !== undefined)
					vv ??= t;
				else if (t.decl)
					decl ??= t;
				else if (t.def)
					def ??= t;
				else unset ??= t;
		}
		if (vv)
			return cache.set(u, t = vv.exported ? vv : null),
				type & AccessType.Export ? (t ?? undefined) : vv;
		if (t = decl ?? def)
			return cache.set(u, t), t;
	}
	if (ahkVersion >= alpha_31 && name[0] === '_')
		return unset;
	mods ??= mod.modules ?? [mod];
	for (let i = mods.length; i;) {
		const m = mods[--i], imps = (t = m.import)?.filter(i => i.wildcard);
		if (!imps?.length) continue;
		t!.alias ?? resolveImports(getLexer(m.uri));
		for (let i = imps.length; i;) {
			const imp = imps[--i];
			if (!imp.mod || !(t = getModuleMember(imp.mod, name, AccessType.All | AccessType.Export, cache)))
				continue;
			if (imp.wildcard !== Wildcard.Export)
				return type & AccessType.Export ? undefined : t;
			return cache.set(u, t), t;
		}
	}
	if (unset && !Object.hasOwn(ahkVars, name) && !ahkWinapi?.declaration[name])
		return cache.set(u, unset), unset;
}

const EM = new Map;
function getModuleMembers(mod: Module, type: AccessType, cache = new Map<string, Map<string, AhkSymbol>>) {
	const u = mod.uri || mod.name.toUpperCase();
	let result = cache.get(u)!;
	if (type === (AccessType.All | AccessType.Export)) {
		if (result) return result;
		cache.set(u, EM);
	}
	const mods = mod.modules ?? [mod], imps = [];
	const hasExport = type & AccessType.Export;
	const hasExplicit = type & AccessType.Explicit;
	const hasImplicit = type & AccessType.Implicit;
	let k, v, t, prefix, get = (m: Module) => m.declaration;
	if (hasExport) {
		if (ahkVersion >= alpha_31)
			prefix = '_';
		else get = (m: Module) => m.export ?? {};
	}
	result = new Map;
	for (const m of mods) {
		if (hasExplicit)
			for ([k, v] of Object.entries(get(m)))
				if (prefix !== k[0] && (!(t = result.get(k)) || cmpVarPriority(v, t)))
					result.set(k, v);
		if (!hasImplicit || !(t = m.import)) continue;
		const l = imps.length;
		for (const i of t)
			i.wildcard && imps.push(i);
		imps.length === l || t.alias || resolveImports(getLexer(m.uri));
	}
	const shadowed = new Set(result.keys()), unsets = [], removes = [];
	for ([k, v] of result) {
		if (v.exported === false)
			removes.push(k);
		else if (!v.def)
			shadowed.delete(k), unsets.push(k);
	}
	if (hasExport) for (k of removes) result.delete(k);
	const rs = new Set;
	for (const i of imps.reverse()) {
		if (!i.mod) continue;
		const r = getModuleMembers(i.mod, AccessType.All | AccessType.Export, cache);
		if (rs.has(r)) continue;
		rs.add(r);
		if (!hasExport || i.wildcard === Wildcard.Export) {
			for ([k, v] of r)
				if (!shadowed.has(k))
					result.set(k, v), shadowed.add(k);
		} else for (k of r.keys())
			shadowed.add(k);
	}
	for (k of unsets)
		if (shadowed.has(k) || Object.hasOwn(ahkVars, k) || ahkWinapi?.declaration[k])
			result.delete(k);
	if (type === (AccessType.All | AccessType.Export))
		cache.set(u, result);
	return result;
}

export function cmpVarPriority(a: Variable, b: Variable) {
	if (a.kind !== SymbolKind.Variable) return true;
	if (b.kind === SymbolKind.Variable) {
		if (a.from !== undefined) return b.from === undefined;
		if (a.decl && !a.is_global) return !b.decl || b.is_global;
		if (a.def) return !b.def;
	}
	return false;
}

export function getOverloads(fn: FuncNode) {
	if (typeof fn.overloads === 'string') {
		const label = fn.name || '_';
		const lex = new Lexer(TextDocument.create('', 'ahk2', -10,
			fn.kind === SymbolKind.Function ? fn.overloads :
				`class _ {\n${fn.overloads}\n}`), undefined, -1);
		lex.parseScript();
		const children = (fn.kind === SymbolKind.Function ? lex.children : lex.declaration._?.children ?? []) as FuncNode[];
		const pre = fn.full.match(/^(\(.+?\))?[^([]+/)?.[0] ?? label, fns = [];
		for (const it of children) {
			if (it.name !== label || !it.params)
				continue;
			it.full = pre + it.full.replace(/^(\(.+?\))?[^([]+/, '');
			fns.push(it);
		}
		return fn.overloads = fns.length ? fns : undefined;
	}
	return fn.overloads;
}

export function getParamCount(fn: FuncNode) {
	const { has_this_param, param_optional, params } = fn;
	let min = params.length, max = min, zero;
	if (fn.variadic) {
		max = Infinity;
		if (min > 0 && params[min - 1].arr)
			min--;
	}
	while (min > 0 && params[min - 1].defaultVal !== undefined)
		--min;
	for (let i = 0; i < min; ++i)
		if (params[i].defaultVal === false)
			--min;
	const m = min;
	if (has_this_param as unknown === 1)
		min++, max++;
	if (param_optional !== undefined)
		zero = true, m <= param_optional && (min = 0);
	return { min, max, has_this_param, zero };
}

export function getSymbolDetail(sym: AhkSymbol, lex?: Lexer, remove_re?: RegExp): string | MarkupContent {
	let detail = sym.markdown_detail;
	if (detail === undefined)
		return sym.detail ?? '';
	if (remove_re)
		detail = detail.replace(remove_re, '');
	detail = detail.replace(/\{@link(code|plain)?\b([^{}\n]*)\}/gm, (...m) => {
		let link: string = m[2]?.trim() ?? '', tag = '', name: string | undefined;
		const p = link.search(/[|\s]/);
		if (p !== -1)
			tag = link.substring(p + 1).trim(), link = link.slice(0, p).trim();
		if (lex && (name = link.match(/^(([\w.$#~]|[^\x00-\x7f])+)(\(\))?$/)?.[1])) {
			const n = findSymbol(lex, name, name.includes('.') ?
				link.endsWith(')') ? SymbolKind.Method : SymbolKind.Property :
				link.endsWith(')') ? SymbolKind.Function : SymbolKind.Class);
			if (n && (lex = getLexer(n.uri))) {
				const { start: { line, character } } = n.node.selectionRange;
				const encode_params = encodeURIComponent(JSON.stringify([
					URI.parse(lex.document.uri).toJSON(),
					[-1, { selection: { startLineNumber: line + 1, startColumn: character + 1 } }]
				]));
				tag ||= link, link = `command:_workbench.open?${encode_params}`;
			}
		}
		return /^[a-z]+:/.test(link) && (tag ||= link) ? `[${m[1] === 'code' ? `\`${tag}\`` : tag}](${link})` : ` ${link} ${tag} `;
	});
	if (detail)
		return { kind: 'markdown', value: detail };
	return '';
}

export function matchOverloads(fns: FuncNode[], fi: number, lex: Lexer, pi?: ParamInfo, param_count?: number, skip_min = false) {
	const l = fns.length;
	let r: number[] = [], r2: number[] = [], i;
	for (i = 0; i < l; i++)
		r.push(i);
	if (r.length < 2)
		return r[0];
	if (!pi) return;
	const { tokens } = lex;
	const po = [pi.offset, ...pi.comma, pi.end!];
	for (i = fi; i < (param_count ??= pi.count); i++) {
		const ft = tokens[tokens[po[i]]?.next_token_offset];
		let et;
		for (const index of r.splice(0)) {
			const p = fns[index].params[i - fi];
			if (!p) { r2.push(index); continue; }
			let tt;
			if (p.kind === SymbolKind.String) {
				if (ft?.type === TokenType.String && ft.next_token_offset >= po[i + 1] &&
					escape_str(p.name) === escape_str(ft.content))
					return index;
				tt = [STRING];
			} else tt = p?.type_annotations;
			if (!tt || tt.includes(ANY))
				r.push(index);
			else {
				// if (p.defaultVal !== undefined && !tt.includes(UNSET))
				// 	tt = [...tt, UNSET];
				et ??= !ft || ft.offset >= po[i + 1] ? [UNSET] :
					decltypeExpr(lex, ft, po[i + 1]);
				if (matchTypes(tt, et))
					r.push(index);
			}
		}
		if (r.length < 2)
			return r[0];
		r.push(...r2), r2.length = 0;
	}
	if (r.length === 2 && r[0] === 0 && fns[0].overloads)
		return r[1];
}

export function matchTypes(target: (string | AhkSymbol)[], expr_tp: AhkSymbol[]) {
	const set = new Set, ets = new Set(expr_tp);
	if (!ets.size || ets.has(ANY)) return true;
	for (let tp of target) {
		if (set.has(tp = literal2Sym(tp))) continue;
		set.add(tp);
		if (typeof tp === 'string') {
			return false;
		}
		for (const t of ets) {
			if (t.kind !== tp.kind)
				continue;
			if (t === tp || t.name === tp.name) {
				ets.delete(t);
				break;
			}
		}
	}
	return !ets.size;
}

//#region library
export let includeCache: Record<string, Record<string, string>> = {};
export let includedCache: Record<string, Record<string, string>> = {};
export function updateIncludeCache() {
	includeCache = {}, includedCache = {};
	for (const lex of Object.values(lexers))
		traverseInclude(lex);
}

export function traverseInclude(lex: Lexer, included?: Record<string, string>) {
	const { uri, fsPath, include, is_virtual, module } = lex;
	let hascache = true, u;
	let cache = includeCache[uri] ??= (hascache = false, { [uri]: fsPath });
	included = ((included ??= includedCache[uri])) ? { ...included } : {};
	if (!is_virtual)
		included[uri] ??= fsPath;
	for (u in include) {
		if (!(u in cache)) {
			Object.assign(includedCache[u] ??= {}, included);
			if (!(lex = lexers[u]))
				continue;
			if (hascache && (u in included)) {
				cache[u] = included[u];
				continue;
			}
			const c = traverseInclude(lex, included);
			if (c[uri]) {
				cache = includeCache[uri] = Object.assign(c, cache);
			} else Object.assign(cache, c);
		} else if (includedCache[u] ??= { ...included }, !(u in included) && (lex = lexers[u]))
			traverseInclude(lex, included);
	}
	if (!module) return cache;
	for (const m of Object.values(module)) {
		(m.uri in included) || traverseInclude({
			uri: u, fsPath: '', is_virtual, include: m.include
		} as Lexer);
	}
	return cache;
}

export function findLibrary(path: string, libdirs: string[], workdir: string = '', check_exists = false) {
	let m: RegExpMatchArray | null, uri = '';
	const raw = path;

	if (path.startsWith('<') && path.endsWith('>')) {
		if (!(path = path.slice(1, -1))) return;
		const search: string[] = [path + '.ahk'];
		if ((m = path.match(/^((\w|[^\x00-\x7f])+)_.*/))) search.push(m[1] + '.ahk');
		for (const dir of libdirs) {
			for (const file of search)
				if (existsSync(path = join(dir, file))) {
					uri = URI.file(path).toString().toLowerCase();
					return { uri, path: lexers[uri]?.fsPath ?? path, raw };
				}
		}
	} else {
		if (path.indexOf(':') < 0)
			path = resolve(workdir, path);
		else if (path.includes('..'))
			path = resolve(path);
		if (check_exists && !existsSync(path))
			return;
		uri = URI.file(path).toString().toLowerCase();
		return { uri, path: lexers[uri]?.fsPath ?? path, raw };
	}
}

export function resolveImports(lex?: Lexer) {
	if (!lex?.imports || lex.importMod) return;
	const cache = {};
	lex.importMod = {};
	for (const imp of lex.imports)
		resolveImport(lex, imp, cache);
}

function resolveImport(lex: Lexer, imp: Import & { mod?: Module }, cache = {}) {
	const mods = lex.importMod!, alias = imp.alias ??= {}, decl: Record<string, Variable> = {};
	const vars = (imp.mod ?? lex).importVar ??= new Set;
	for (const i of imp) {
		let n = i.from.toUpperCase();
		const m = mods[n] ??= findDirectiveModule(n, lex, cache) ??
			findFileModule(n, lex, cache) ?? false;
		if (!m) {
			lex.addDiagnostic(diagnostic.modulenotfound(i.from), i.tk.offset, i.tk.length);
			continue;
		}
		i.mod = m;
		for (const v of i.var) {
			let r, t;
			n = v.alias?.toUpperCase() ?? '';
			if (!n) {
				for (const o of m.modules ?? [m])
					if (r = o.export?.[''])
						break;
				r ??= m;
			} else vars.add(r = getModuleMember(m, n) ?? {
				name: v.alias!, kind: SymbolKind.Variable, uri: m.uri,
				range: ZERO_RANGE, selectionRange: ZERO_RANGE,
			});
			v.alias_to = r ?? (r = v, null), decl[n = v.name.toUpperCase()] ??= v;
			if (r !== (t = alias[n] ??= r)) {
				if (r.selectionRange === t.selectionRange) {
					const a = (r as Module).modules, b = (t as Module).modules;
					if (a?.length === b?.length && new Set(a).isSubsetOf(new Set(b)))
						continue;
				}
				v.has_warned ??= lex.diagnostics.push({
					message: diagnostic.conflictserr('import', t instanceof Array ? 'Module' :
						t.kind === SymbolKind.Variable ? 'import variable' : sym_type(t), v.name),
					range: v.selectionRange, relatedInformation: [sym_related_msg(decl[n])]
				});
			}
		}
	}
}

export function traverseRelevance(lex: Lexer, all = false) {
	const r = Object.keys(lex.getRelevance(undefined, true)), ls: Lexer[] = [];
	let i, l, m, n;
	for (let u of r) {
		if ((i = u.indexOf('|')) !== -1) {
			if (!r.includes(u = u.substring(0, i))) {
				for (n in lexers[u]?.getRelevance(undefined, true))
					r.includes(n) || r.push(n);
			}
			continue;
		}
		for (n in (l = lexers[u])?.module)
			if (!r.includes(i = `${u}|${n}`))
				for (m in includeCache[i])
					r.includes(m) || r.push(m);
		if (!l) continue;
		ls.push(l);
		all && l.importLex?.forEach(l => r.includes(l.uri) || r.push(l.uri));
	}
	return ls;
}

function findIncludeEntry(lex: Lexer) {
	let t; 
	if ((t = lex.entry.module ?? lex.entry.main))
		if ((t = lexers[URI.file(t).toString().toLowerCase()]))
			return [t];
	t = includedCache[lex.uri];
	if (!t) return [lex];
	const uris = Object.keys(t), r = [], result = [];
	let u, mu = '', mn = Infinity, i;
	for (u of uris) {
		i = 0, u = u.replace(/\|.+/, '');
		for (let t in includedCache[u])
			i++, uris.includes(t) || uris.push(t);
		!i ? r.push(u) : i < mn && (mu = u, mn = i);
	}
	!r.length && r.push(mu);
	for (u of r)
		(u = lexers[u]) && result.push(u);
	!result.length && result.push(lex);
	return result;
}

function findMainEntry(lex: Lexer) {
	if (lex.entry.main) {
		const l = lexers[URI.file(lex.entry.main).toString().toLowerCase()];
		if (l)
			return [l];
	}
	let ml = lex, mn = Infinity, i, l;
	const lexs = findIncludeEntry(lex), result = [];
	for (l of lexs) {
		if (!(i = l.importedLex?.size))
			result.push(l);
		else {
			i < mn && (ml = l, mn = i);
			for (l of l.importedLex)
				if (!lexs.includes(l))
					for (l of findIncludeEntry(l))
						lexs.includes(l) || lexs.push(l);
		}
	}
	!result.length && result.push(ml);
	return result;
}

function findDirectiveModule(n: string, lex: Lexer, cache: Record<string, Lexer[]>) {
	if (!isIdentifier(n ||= '__INIT'))
		return;
	return ((cache as unknown as Record<string, Module | false>)[`${lex.uri}|${n}`] ??= get()) || undefined;
	function get() {
		let mods: Module[] = [], ls: Lexer[] | undefined, all, ml, u, l;
		if (n === 'AHK') {
			mods.push(ahkModule);
			all = cache.ALL ??= traverseRelevance((cache.__MAIN ??= findMainEntry(lex))[0], true)
		} else if (n === '__MAIN') {
			ls = cache.__MAIN ??= findMainEntry(lex), ml = ls[0];
			all = cache.ALL ??= traverseRelevance(ml, true);
		} else if (ml = lex, n === '__INIT')
			ls = findIncludeEntry(lex);
		if (ls?.length === 1) {
			if (!all) {
				const e = ls[0].entry;
				if (!e.module || e.main === e.module)
					ls = cache.__MAIN ??= ls, n = '__MAIN', ml = ls[0],
						all = cache.ALL ??= traverseRelevance(ml, true);
			}
			for (u in includeCache[ml!.uri])
				(l = lexers[u]) && l !== ml && ls.push(l);
		}
		ls ??= [], mods.push(...ls);
		if (all) {
			for (l of all)
				(u = l.module?.[n]) && (mods.push(u), ls.push(l));
			if (n === '__MAIN')
				n = '__INIT';
		}
		if (ml) for (l of cache[ml.uri] ??= traverseRelevance(ml))
			(u = l.module?.[n]) && (mods.push(u), ls.push(l));
		for (l of ls)
			(l.importedLex ??= new Set).add(lex) && (lex.importLex ??= new Set).add(l);
		if (mods.length > 1)
			return flatModule(createModules(n, mods));
		return (u = mods.pop()) ? flatModule(u) : false;
	}
}

function findFileModule(path: string, lex: Lexer, cache: Record<string, Lexer[]>) {
	if (process.env.BROWSER) return;
	let m;
	m = /:([^\x00-\x2f\x3a-\x40\x5b-\x5e\x60\x7b-\x7f]*)$/.exec(path);
	m && (path = path.substring(0, m.index), m = m[1]);
	m ||= '__INIT';
	if (!path)
		return findDirectiveModule(m, lex, cache);
	if (path[0] === '*') {
		let lex = utils.getRCData?.(path.substring(1))?.lex;
		if (!lex)
			return;
		return findDirectiveModule(m, lex, cache);
	}
	const dirs = getImportPath(lex);
	for (let d of dirs) {
		let f = resolve(d, path), s;
		try {
			s = statSync(d = f);
			if (s.isDirectory())
				s = statSync(d = `${f}\\__Init.ahk`);
			if (!s.isFile())
				throw 0;
		} catch {
			try {
				if (!statSync(d = `${f}.ahk`).isFile())
					continue;
			} catch { continue; }
		}
		let t = lexers[URI.file(d).toString().toLowerCase()];
		const o = { ...lex.entry };
		if (t) {
			o.module = t.fsPath;
			if (!isScriptEntryEqual(o, t.entry, true))
				t.initLibDirs(o), t.update();
		} else if ((t = openAndParse(o.module = restorePath(d), false, true, o)!)) {
			parseInclude(t, o), traverseInclude(t);
		}
		if (!t) break;
		(t.importedLex ??= new Set).add(lex) && (lex.importLex ??= new Set).add(t);
		return findDirectiveModule(m, t, cache);
	}
}

export function flatModule(mod: Module) {
	if (mod.flat) return mod;
	const mods = mod.modules ?? [mod];
	const set = new Set(mods);
	let t, u;
	t = Object.assign({}, ...mods.map(m => includeCache[`${m.uri!}${m.name && `|${m.name.toUpperCase()}`}`]));
	for (u in t)
		if ((t = lexers[u]) && !set.has(t))
			set.add(t), mods.push(t);
	if (mods.length > 1 && !mod.modules)
		mod = createModules(mod.name, mods, mod.uri);
	mod.modules?.sort((a, b) => ((b as Lexer).d ?? 0) - ((a as Lexer).d ?? 0));
	return mod.flat = true, mod;
}

//#endregion

export function getModule(uri: string) {
	const i = uri.lastIndexOf('|');
	return i === -1 ? lexers[uri] : lexers[uri.substring(0, i)]?.module?.[uri.substring(i + 1)];
}

export function getLexer(uri = '') {
	const i = uri.lastIndexOf('|');
	return i === -1 ? lexers[uri] : lexers[uri.substring(0, i)];
}

export function getAllModules(lex: Lexer, mod?: Module): Module[] {
	let i, t, u;
	if (mod) {
		t = mod.flat ? mod : findDirectiveModule(mod.name.toUpperCase(), lex, {}) ?? flatModule(mod);
		return (t.modules as Lexer[])?.sort((a, b) => (b.d ?? 0) - (a.d ?? 0) || (a === mod ? -1 : 0)) ?? [t];
	}
	const r = lex.relevance, rr = { ...r }, mm = new Set<string>(), cc = {};
	for (u in r) {
		if ((i = u.indexOf('|')) !== -1 && !mm.has(u = u.substring(i + 1))) {
			mm.add(u), t = findDirectiveModule(u, lex, cc);
			if (!t) continue;
			for (let o of t.modules ?? [t])
				if (!Object.hasOwn(rr, u = `${o.uri!}|${o.name.toUpperCase()}`))
					Object.assign(rr, includeCache[u]);
		}
	}
	if ((t = lex.entry).main || !mm.size && (!t.module || t.main === t.module))
		if ((t = findDirectiveModule('__MAIN', lex, cc)))
			return (t.modules as Lexer[])?.sort((a, b) => (b.d ?? 0) - (a.d ?? 0)) ?? [t];
	const r1: Module[] = [], r2: Module[] = [lex];
	delete rr[lex.uri];
	for (u in rr)
		(t = getModule(u)) && ((t as Lexer).d ? r1 : r2).push(t);
	return r1.concat(r2);
}

interface ImportNode { import?: Import, uri?: string }
function join_importnode(mods: ImportNode[], scope?: AhkSymbol) {
	if (scope) {
		const ms = [];
		do {
			(scope as ImportNode).import && ms.push(scope as ImportNode);
		} while (scope = scope.parent);
		if (ms.length)
			mods = [...mods, ...ms.reverse()];
	}
	return mods;
}

function getImplicitImport(mods: ImportNode[], name: string, scope?: AhkSymbol): { node: AhkSymbol, mod: Module } | undefined {
	if (ahkVersion >= alpha_31 && name[0] === '_')
		return;
	const node = getModuleMember({ name: '', modules: join_importnode(mods, scope) } as Module, name, AccessType.Implicit);
	return node && { node, mod: getModule(node.uri!)! };
}

export function getImplicitImports(mods: ImportNode[], wildcard = Wildcard.Import, scope?: AhkSymbol, ...others: Record<string, AhkSymbol>[]): Record<string, AhkSymbol> {
	const o: Record<string, AhkSymbol> = {};
	const r = getModuleMembers({ name: '', modules: join_importnode(mods, scope) } as Module,
		AccessType.Implicit | (wildcard === Wildcard.Export ? AccessType.Export : 0));
	Object.assign(o, ...others);
	for (const [k, v] of r)
		o[k] = v;
	return o;
}

function moduleInclude(mod: Module, m: Module) {
	return (mod.modules ?? [mod]).some(t => t === m || t.uri === m.uri);
}

export function getModuleImporteds(mod: Module) {
	let u = mod.uri, t, v;
	const rs = new Map<Module, Import>(), r = new Map;
	for (u in { [u]: '', ...includedCache[u] }) {
		const l = getLexer(u);
		if (!l?.importedLex) continue;
		for (t of l.importedLex) {
			resolveImports(t);
			for (const m of [t, ...Object.values(t.module ?? {})]) {
				const imp = m.import;
				const rr = imp?.flatMap(i => {
					t = i.mod;
					if (t && (r.get(t) ?? (r.set(t, v = moduleInclude(t, mod)), v)))
						return i;
					return [];
				});
				if (rr?.length)
					rs.set(m, rr);
			}
		}
	}
	return rs;
}

export function collectImportedModules(mod: Module) {
	const ls = new Set<Module>(), v1 = new Set();
	(function traverse(mod: Module) {
		const r = new Map;
		let u = mod.uri;
		if (v1.has(mod)) return;
		v1.add(mod);
		for (u in { [u]: '', ...includedCache[u] }) {
			getLexer(u)?.importedLex?.forEach(lex => {
				let v;
				for (const imp of lex.imports ?? [])
					for (const i of imp) {
						const im = i.mod;
						if (im && (r.get(im) ?? (r.set(im, v = moduleInclude(im, mod)), v && ls.add(imp.mod ?? lex))))
							i.wildcard === Wildcard.Export && traverse(imp.mod ?? lex);
					}
			});
		}
	})(mod);
	return ls;
}