import { existsSync } from 'fs';
import { opendir, stat } from 'fs/promises';
import { basename, join, relative, resolve } from 'path';
import { CancellationToken, CompletionItem, CompletionParams, InsertTextFormat, TextEdit } from 'vscode-languageserver';
import {
	$DIRPATH, $DLLFUNC, $FILEPATH, ANY, AccessModifier, AhkSymbol, ClassNode, CompletionItemKind, CompletionTriggerKind,
	FuncNode, Lexer, Maybe, Module, Property, STRING, SemanticTokenTypes, SymbolKind, Token, TokenType, URI, Variable, Wildcard, ZERO_RANGE,
	a_Vars, ahkModule, ahkVars, ahkVersion, ahkWinapi, alpha_3, builtinLexs, completionItemCache, completionitem, configCache,
	decltypeExpr, dllcallTypes, findClass, findSymbol, findSymbols, generateFuncComment, getAllModules, getCallInfo,
	getClassBase, getClassConstructor, getClassMember, getClassMembers, getImplicitImports, getImportPath, getLexer, getSymbolDetail, isIdentifier,
	kindSortChar, lexers, libSymbols, makeSearchRegExp, traverseRelevance, utils, winapis
} from './common';

const classkw = ['struct', 'class'];
const mod_opts = ['Lazy', 'NoRun'].map(label => ({ label }));
export async function completionProvider(params: CompletionParams, _token: CancellationToken): Promise<Maybe<CompletionItem[]>> {
	let { position, textDocument: { uri } } = params;
	const lex = Lexer.curr = lexers[uri = uri.toLowerCase()], vars: Record<string, unknown> = {};
	if (!lex || _token.isCancellationRequested) return;
	let items: CompletionItem[] = [], cpitem = items.pop()!, ms: { mod?: Module, scope?: AhkSymbol };
	let l: string, path: string, pt: Token | undefined, scope: AhkSymbol | undefined, mod, temp;
	const { triggerKind, triggerCharacter } = params.context ?? {};
	const clsindex: Record<string, string> = {};

	//#region /**|
	if (triggerCharacter === '*') {
		const tk = lex.tokens[lex.document.offsetAt(position) - 3];
		if (tk?.type === TokenType.BlockComment) {
			if (!tk.previous_token?.type && tk === lex.findToken(0)) {
				items.push({
					label: '/** */', detail: 'File Doc',
					kind: CompletionItemKind.Text,
					insertTextFormat: InsertTextFormat.Snippet,
					textEdit: TextEdit.replace({
						start: lex.document.positionAt(tk.offset),
						end: lex.document.positionAt(tk.offset + tk.length)
					}, [
						'/************************************************************************',
						' * @description ${1:}',
						' * @author ${2:}',
						' * @date ${3:$CURRENT_YEAR/$CURRENT_MONTH/$CURRENT_DATE}',
						' * @version ${4:0.0.0}',
						' ***********************************************************************/',
						'$0'
					].join('\n'))
				});
			}
			const symbol = is_symbol_comment(tk);
			if (symbol) {
				const fn = symbol as FuncNode;
				items = [{
					label: '/** */', detail: 'JSDoc Comment',
					kind: CompletionItemKind.Snippet,
					insertTextFormat: InsertTextFormat.Snippet,
					textEdit: TextEdit.replace({
						start: lex.document.positionAt(tk.offset),
						end: lex.document.positionAt(tk.offset + tk.length)
					}, '/**\n * $0\n */')
				}];
				if (fn.params)
					items[0].textEdit!.newText = generateFuncComment(lex, fn);
			}
		}
		return items;
	}
	//#endregion

	//#region ;@| /*@|
	if (triggerCharacter === '@') {
		const tk = lex.findStrOrComment(lex.document.offsetAt(position) - 1);
		if (tk && (tk.type & TokenType.Comment)) {
			const is_same_line = lex.document.positionAt(tk.offset).line === position.line;
			const comment_prefix = tk.type === TokenType.BlockComment ? '/*' : ';';
			return completionItemCache.directive['@'].filter(it => comment_prefix.includes(l = it.data) && (is_same_line || l !== '/'));
		}
		return;
	}
	//#endregion

	const commitCharacters = Object.fromEntries(Object.entries(configCache.CompletionCommitCharacters ?? {})
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		.map((v: any) => (v[1] = (v[1] || undefined)?.split(''), v)));
	// eslint-disable-next-line prefer-const
	let { text, word, token, range, linetext, kind, symbol } = lex.getContext(position, true);
	let right_is_paren = '(['.includes(linetext[range.end.character] || '\0');
	const { line, character } = position;
	let isexpr = false, expg = makeSearchRegExp(word), offset, lexs: Lexer[] | undefined;

	switch (token.type) {
		case TokenType.Unknown:
			if (token.content === '.')
				break;
			if (token.content !== '#')
				return;
		// #|   // fall through
		case TokenType.Directive:
			return token.topofline === 1 ? completionItemCache.directive['#'] : [];
		// x|::
		// :|:xxx::
		case TokenType.Hotkey:
		case TokenType.HotkeyLine: {
			if (!token.ignore)
				return completionItemCache.key.filter(it => !it.label.toLowerCase().includes('alttab'));
			const o = lex.document.offsetAt(position) - token.offset;
			if (0 < o && o <= token.content.indexOf(':', 1))
				return completionItemCache.option.hotstring;
			return;
		}
		case TokenType.Comment:
		case TokenType.InlineComment: return;
		case TokenType.BlockComment:
			if (!/[<>{(|:.,][ \t]*$/.test(linetext.substring(0, range.start.character)))
				return;
			if (text.includes('.')) {
				for (const it of Object.values(findClass(lex, text.replace(/\.[^.]*$/, ''), position)?.property ?? {})) {
					if (it.kind === SymbolKind.Class && expg.test(it.name))
						items.push(convertNodeCompletion(it));
				}
			} else add_classes(true);
			return items;
		//#region #include |, ::xxx::|, xxx::|
		case TokenType.EOF:
		case TokenType.Text:
			//#include |
			if ((pt = token.previous_token)?.type === TokenType.Directive) {
				let isdll = false;
				switch (pt!.content.toLowerCase()) {
					case '#import': return import_items();
					case '#module':
						return /[ \t*]/.test(token.content) ? mod_opts : undefined;
					case '#dllload': isdll = true;
					// fall through
					case '#include':
					case '#includeagain': {
						if (process.env.BROWSER)
							return;
						const l = lex.document.offsetAt(position) - token.offset;
						const text = token!.content;
						let pre = text.slice(0, l);
						let paths: string[], c = pre[0], inlib = false;
						if ('\'"'.includes(c))
							pre = pre.slice(1);
						else c = '';
						pre = pre.replace(/^\*i[ \t]/i, '');
						if (pre.startsWith('*')) {
							expg = makeSearchRegExp(pre.slice(1));
							for (const k of utils.getRCData?.()?.paths ?? [])
								expg.test(k) && add_item(k, CompletionItemKind.File);
							return items;
						}
						if (pre[0] === '<')
							c = '>' + c, pre = pre.slice(1);
						if (/["<>*?|]/.test(pre) || isdll && c.startsWith('>'))
							return;
						if (!c.startsWith('>') && text.includes('%')) {
							if (text.replace(/%[^%]+%/g, m => '\0'.repeat(m.length))[l] === '\0')
								return Object.values(ahkVars).filter(it =>
									it.kind === SymbolKind.Variable && expg.test(it.name))
									.map(convertNodeCompletion);
							const t: typeof a_Vars = { ...a_Vars, scriptdir: lex.scriptdir, linefile: lex.fsPath };
							pre = pre.replace(/%a_(\w+)%/i, (m0, m1) => {
								const a_ = t[m1.toLowerCase()];
								return typeof a_ === 'string' ? a_ : '\0';
							});
							if (pre.includes('\0'))
								return;
						}
						if (isdll)
							paths = [((temp = lex.dlldir.get(position.line))) ? temp : lex.scriptpath, 'C:\\Windows\\System32'];
						else if (c.startsWith('>'))
							paths = lex.libdirs, inlib = true;
						else {
							let t = lex.scriptpath;
							const l = position.line;
							for (const [k, v] of lex.includedir)
								if (k < l)
									t = v;
								else break;
							paths = [t];
						}
						if (c) {
							if (text.endsWith(c) || text.endsWith('>'))
								c = '';
							else if (c.length === 2 && text.endsWith(c[1]))
								c = c[0];
						}

						const extreg = isdll ? /\.(dll|ocx|cpl)$/i : inlib ? /\.ahk$/i : /\.(ahk2?|ah2)$/i;
						await add_paths(false, extreg, paths, inlib ? 1 : 0, pre, c);
						return items;
					}
				}
				return;
			} else if (pt?.type === TokenType.HotkeyLine) {
				// ::xxx::|
				if (pt.ignore)
					return (add_texts(), items);
				// xxx::|
				items.push(...completionItemCache.key), kind = SymbolKind.Event;
				break;
			} else if (token.type)
				break;
		//#endregion
		// fall through
		default: {
			if (token.callsite || token.topofline > 0 && token.type !== TokenType.String)
				break;
			const tp = [TokenType.Comma, TokenType.Dot, TokenType.Assign, TokenType.Number, TokenType.Operator, TokenType.Reserved, TokenType.String, TokenType.Identifier];
			const maxn = token.type === TokenType.String ? 0 : 4, tokens = lex.tokens;
			let i = 0, t;
			let cs = (pt = token).callsite, pi = cs?.paraminfo;
			while ((pt = (t = tokens[pt.previous_pair_pos!]) ?? pt.previous_token)) {
				if (++i === maxn)
					break;
				if (t) {
					isexpr = true;
					if (!(pt = t.previous_token) || pt.topofline > 0)
						break;
					continue;
				}
				isexpr ||= pt.next_pair_pos !== undefined || tp.includes(pt.type);
				if ((cs ??= pt.callsite) || pt.topofline > 0)
					break;
				if ((pi ??= pt.paraminfo)) {
					pt = tokens[pi.offset]?.previous_token, i++, isexpr = true;
					break;
				}
			}
			(cs ?? pi) && (pi ??= cs?.paraminfo, isexpr = true);
			if (pt?.type === TokenType.Reserved) {
				switch (l = pt.content.toLowerCase()) {
					case 'class':
					case 'struct':
						if (i === 2)
							return [{ label: 'extends', kind: CompletionItemKind.Keyword, preselect: true }];
						if (i === 3 && token.previous_token?.content.toLowerCase() === 'extends')
							i = 1;
						else return;
					// fall through
					case 'catch':
						if (i !== 1) return;
						if (!text) {
							let tk = token;
							const off = lex.document.offsetAt(range.end);
							for (text = token.content; (tk = tokens[tk.next_token_offset!]) && tk.offset < off; text += tk.content);
							if (isIdentifier(text.replaceAll('.', ''))) {
								for (const it of Object.values(findClass(lex, text, position)?.property ?? {})) {
									if (it.kind === SymbolKind.Class && expg.test(it.name))
										items.push(convertNodeCompletion(it));
								}
							}
						} else add_classes();
						return items;
					case 'break':
					case 'continue':
					case 'goto': {
						if (i === 1 && token.type && token.type !== TokenType.Identifier)
							return;
						({ mod, scope } = ms = lex.searchScopedNode(position));
						let labels = (scope as FuncNode | undefined ?? mod ?? lex).labels, data;
						const offset = lex.document.offsetAt(position);
						for (const n in labels) {
							if (!expg.test(n))
								continue;
							for (const it of labels[n]) {
								if (!it.def) break;
								if ((data = it.data as number) === undefined || data < offset &&
									offset < (tokens[data].next_pair_pos ?? Infinity)) {
									items.push(convertNodeCompletion(it));
									break;
								}
							}
						}
						if (!scope) {
							const f = mod ?? lex;
							lexs ??= getAllModules(lex, mod) as Lexer[];
							for (const l of lexs) {
								if (l === f) continue;
								for (const n in labels = l.labels) {
									if (!expg.test(n))
										continue;
									for (const it of labels[n]) {
										if (!it.def) break;
										if (it.data !== undefined)
											continue;
										items.push(convertNodeCompletion(it));
										break;
									}
								}
							}
						}
						if (i === 1 || i === 2 && !maxn)
							return items;
						if (maxn)
							for (const it of items)
								it.insertText = `'${it.insertText}'`;
					}
				}
			} if (pt?.type === TokenType.Directive && pt.content.toLowerCase() === '#import')
				return import_items(pt, pi?.name);
			//#region string items
			else if (!maxn && !token.ignore) {
				const cache = new Set<AhkSymbol | string>;
				const ci = (pi && getCallInfo(lex, position, pi))!;
				let kind: CompletionItemKind, command: { title: string, command: string } | undefined;
				const endchar = text.substring(1).endsWith(text[0]) ? '' : text[0];
				const text2item: (label: string) => CompletionItem = !endchar ? (label) => ({ label, kind, command }) :
					(label) => ({ label, kind, insertText: `${label}${endchar}` });
				const esc = token.content[0] === '"' ?
					(s: string) => s.replaceAll(/`.|"/g, s => s === '"' ? '`"' : s === "`'" ? "'" : s) :
					(s: string) => s.replaceAll(/`.|'/g, s => s === "'" ? "`'" : s === '`"' ? '"' : s);
				if (ci) {
					let fn: FuncNode, l: string, index: number, is_builtin, it;
					const ctx = lex.getContext(ci.pos);
					const syms = findSymbols(lex, ctx) ?? [];
					const bases: ClassNode[] = [], set: AhkSymbol[] = [];
					for (it of syms) {
						fn = it.node as FuncNode;
						if (set.includes(fn)) continue; set.push(fn);
						if (fn.kind === SymbolKind.Variable) {
							syms.push(...decltypeExpr(lex, ctx.token, ctx.range.end).map(it => ({ node: it } as typeof syms[0])));
							continue;
						}
						is_builtin = fn.is_builtin, index = ci.index, l = fn.name.toLowerCase();
						kind = CompletionItemKind.Value, command = { title: 'cursorRight', command: 'cursorRight' };
						switch (is_builtin && ((it as { kind?: SymbolKind }).kind ?? ci.kind)) {
							case SymbolKind.Method:
								switch (l) {
									case 'set': if (fn.params?.[2]?.arr === 2) index = index % 2; break;
									case 'deleteprop': case 'getmethod': case 'getownpropdesc':
									case 'hasownprop': case 'hasmethod': case 'hasprop': {
										if (index !== 0 || !it.parent)
											continue;
										const filter = l.endsWith('method') ? (kind: SymbolKind) => kind !== SymbolKind.Method : undefined;
										for (const m of Object.values(getClassMembers(lex, it.parent as ClassNode, bases)))
											if (expg.test(m.name) && !filter?.(m.kind))
												add_item(m.name, m.kind === SymbolKind.Method ?
													CompletionItemKind.Method : CompletionItemKind.Property);
										continue;
									}
									case 'bind': case 'call':
										set.pop();
										// eslint-disable-next-line @typescript-eslint/no-explicit-any
										if (!it.parent || ![SymbolKind.Function, l === 'call' && SymbolKind.Class].includes(it.parent.kind as any))
											break;
										else {
											const node = it.parent;
											syms.push({ node, uri: node.uri!, kind: node.kind } as typeof syms[0]);
											continue;
										}
								}
								break;
							case SymbolKind.Function:
								switch (l) {
									case 'dynacall':
										if (index !== 0)
											continue;
									// fall through
									case 'dllcall':
										if (index === 0) {
											await add_dllexports();
											continue;
										}
										index++;
									// fall through
									case 'comcall':
										if (index > 1 && index % 2 === 0) {
											for (const name of ['cdecl'].concat(dllcallTypes))
												add_item(name, CompletionItemKind.TypeParameter) && (cpitem.commitCharacters = ['*']);
										}
										continue;
									case 'comobject':
										if (index === 0)
											items.push(...(await utils.sendAhkRequest?.<string[]>('GetProgID', []) ?? [])
												?.filter(s => expg.test(s)).map(text2item) ?? []);
										continue;
									case 'numget':
										if (index === 2 || index === 1)
											index = 0;
										else continue;
									// fall through
									case 'numput':
										if (index % 2 === 0)
											for (const name of dllcallTypes.filter(v => !/str$/i.test(v)))
												add_item(name, CompletionItemKind.TypeParameter);
										continue;
									case 'hotkey':
										if (index < 2)
											items.push(...completionItemCache.key.filter(it => expg.test(it.label)));
										continue;
									case 'objbindmethod': case 'hasmethod':
									case 'objhasownprop': case 'hasprop':
										if (index === 1) {
											const comma = pi?.comma[0];
											if (!comma) continue;
											const filter = l.endsWith('method') ? (kind: SymbolKind) => kind !== SymbolKind.Method : undefined;
											for (const cls of decltypeExpr(lex, lex.findToken(pi!.offset + 1, true), comma))
												for (const it of Object.values(getClassMembers(lex, cls, bases)))
													if (expg.test(it.name) && !filter?.(it.kind))
														add_item(it.name, it.kind === SymbolKind.Method ?
															CompletionItemKind.Method : CompletionItemKind.Property);
										}
										continue;
								}
						}
						if (fn.kind === SymbolKind.Class) {
							if (ci.kind === SymbolKind.Property)
								fn = getClassMember(getLexer(fn.uri), fn, '__item', false) as FuncNode;
							else fn = getClassConstructor(fn as unknown as ClassNode)?.node as FuncNode;
						}
						const param = fn?.params?.[index];
						if (!param) continue;
						if (is_builtin) {
							if (param.name === 'Keys') {
								kind = CompletionItemKind.Text, command = undefined;
								l.includes('send') && items.push(...['Blind', 'DownR', 'DownTemp'].map(text2item));
								items.push(...completionItemCache.key.filter(it => expg.test(it.label)));
								continue;
							}
							if (param.name === 'WinTitle') {
								items.push(...completionItemCache.option.ahk_criteria.filter(it => expg.test(it.label)));
								continue;
							}
						}
						await add_annotations(param.type_annotations || [], (fn.parent as ClassNode)?.type_params,
							(it.parent ?? it.node) as ClassNode);
					}
				}
				if (!items.length && (pt = token.previous_token)?.content === ':=' &&
					(pt = pt?.previous_token)?.type === TokenType.Identifier) {
					const syms = findSymbols(lex, lex.getContext(lex.document.positionAt(pt!.offset))) ?? [];
					kind = CompletionItemKind.Value, command = { title: 'cursorRight', command: 'cursorRight' };
					for (const sym of syms)
						await add_annotations(sym.node.type_annotations || []);
				}
				!items.length && !`'"`.includes(triggerCharacter!) && add_texts();
				return items;
				async function add_annotations(annotations: (string | AhkSymbol)[],
					type_params?: Record<string, AhkSymbol>, _this?: ClassNode) {
					let t;
					for (let s of annotations) {
						if (cache.has(s))
							continue;
						cache.add(s);
						switch (s) {
							case $DIRPATH:
								await add_paths(true);
								break;
							case $DLLFUNC:
								await add_dllexports();
								break;
							case $FILEPATH:
								await add_paths();
								break;
							case STRING:
								kind = CompletionItemKind.Text, command = undefined;
								break;
							default:
								if (typeof s === 'string') {
									if (/['"]/.test(s[0]))
										s.endsWith(s[0]) && expg.test(s = esc(s.slice(1, -1))) && items.push(text2item(s));
									else if ((t = type_params?.[s.toUpperCase()]))
										await add_annotations(_this?.generic_types?.[t.data as number] ?? (t.type_annotations || []));
									else if ((t = findSymbol(lex, s)?.node)?.type_annotations && !cache.has(t) && t.kind === SymbolKind.TypeParameter)
										cache.add(t), await add_annotations(t.type_annotations);
									break;
								}
								if (s.data === $FILEPATH) {
									s = (s as ClassNode).generic_types?.[0]?.[0] ?? '';
									if (typeof s === 'string' && /^(['"])\w+(\|\w+)*\1$/.test(s))
										await add_paths(false, new RegExp(`\\.(${s.slice(1, -1)})$`, 'i'));
								}
								break;
						}
					}
				}
			}
			//#endregion
		}
	}

	const join_c = configCache.FormatOptions?.brace_style === 0 ? '\n' : ' ';

	// fn|()=>...
	if (symbol) {
		if (!symbol.children && (scope = (ms ??= lex.searchScopedNode(position)).scope)?.kind === SymbolKind.Class) {
			let cls = scope as ClassNode;
			const metafns = ['__Init()', '__Call(${1:Name}, ${2:Params})', '__Delete()',
				'__Enum(${1:NumberOfVars})', '__Get(${1:Key}, ${2:Params})',
				'__Item[$1]', '__New($1)', '__Set(${1:Key}, ${2:Params}, ${3:Value})'];
			items.push(...completionItemCache.snippet);
			if (token.topofline === 1)
				items.push(completionItemCache.keyword.static ?? { label: 'static', kind: CompletionItemKind.Keyword },
					...classkw.slice(ahkVersion > alpha_3 + 18 ? 0 : 1).map(label => ({
						label, insertText: [`${label} $1`, '{\n\t$0\n}'].join(join_c),
						kind: CompletionItemKind.Snippet, insertTextFormat: InsertTextFormat.Snippet
					})));
			if (lex.tokens[token.next_token_offset]?.topofline === 0)
				return token.topofline === 1 ? (items.pop(), items) : undefined;
			const is_static = (symbol as Variable).static ?? false;
			if (is_static)
				metafns.splice(0, 1);
			else cls = cls.prototype ?? {} as ClassNode;
			if (token.topofline)
				metafns.forEach(s => {
					const label = s.replace(/[([].*$/, '');
					items.push({
						label, kind: CompletionItemKind.Snippet,
						insertTextFormat: InsertTextFormat.Snippet,
						insertText: s + join_c + '{\n\t$0\n}'
					});
				});
			for (const it of Object.values(getClassMembers(lex, cls)))
				add_item(it.name, it.kind === SymbolKind.Method ?
					CompletionItemKind.Method : CompletionItemKind.Property);
			return items;
		}
		return;
	}

	if (kind === SymbolKind.Null && text)
		return;

	// obj.xxx|
	if (kind === SymbolKind.Property || kind === SymbolKind.Method) {
		if (!token.symbol && token.semantic?.type === SemanticTokenTypes.property)
			return;
		const props: Record<string, CompletionItem> = {};
		let tps = decltypeExpr(lex, token, range.end), index = 0x20;
		let cls_scope: AhkSymbol | false, cls_base_names: Set<string> | undefined;
		const is_any = tps.includes(ANY), bases: ClassNode[] = [];
		if (linetext[range.end.character] === '.')
			right_is_paren = '(['.includes(linetext[range.end.character + word.length + 1]);
		if (is_any)
			tps = [];
		for (const node of tps) {
			if (node.kind === SymbolKind.Interface) {
				const params = ((node as ClassNode).generic_types?.[0] as string[])?.map(s => `'"`.includes(s[0]) ? s.slice(1, -1) : s);
				if (!params?.length) continue;
				const result = await utils.sendAhkRequest?.<Record<string, number>>('GetDispMember', params) ?? {};
				Object.entries(result).forEach(it => expg.test(it[0]) &&
					add_item(it[0], it[1] === 1 ? CompletionItemKind.Method : CompletionItemKind.Property));
				continue;
			} else if (node.kind === SymbolKind.Module) {
				const m = node as Module, ms = m.modules ?? [m];
				for (const [k, it] of Object.entries(add_implicit_vars(
					get_global_var(ms, lex, uri.substring(0, uri.lastIndexOf('/') + 1), expg),
					getImplicitImports(ms, Wildcard.Export), expg)))
					if (it.def && !(k in props))
						items.push(props[k] = convertNodeCompletion(it));
				continue;
			}
			const omems = getClassMembers(lex, node, bases);
			for (temp of bases)
				clsindex[temp.full] = String.fromCharCode(++index);
			for (const [k, it] of Object.entries(omems)) {
				if (expg.test(k) && (!it.access || isAccessible(it))) {
					if (!(temp = props[k]))
						items.push(props[k] = convertNodeCompletion(it));
					else if (!temp.detail?.endsWith((it as Variable).full ?? '')) {
						temp.detail = '(...) ' + (temp.insertText = it.name);
						temp.commitCharacters = temp.command = temp.documentation = undefined;
						temp.sortText = temp.labelDetails = undefined;
					}
				}
			}
		}
		if (!is_any && (triggerKind !== CompletionTriggerKind.Invoked || word.length < 3))
			return items;
		const objs = new Set([lex.object, ...builtinLexs.values().map(l => l.object)]);
		for (const uri in lex.relevance)
			objs.add(getLexer(uri)?.object);
		objs.delete(undefined!);
		const t = (temp = lex.object.property)[word.toUpperCase()];
		if (t?.length === 1 && at_edit_pos(t[0]))
			delete temp[word.toUpperCase()];
		for (const obj of objs) {
			for (const arr of Object.values(obj))
				for (const [k, its] of Object.entries(arr) as [string, Variable[]][])
					if (expg.test(k)) {
						if (!(temp = props[k])) {
							items.push(props[k] = temp = convertNodeCompletion(its[0]));
							if (its.length === 1)
								continue;
						} else if (temp.detail?.endsWith(its[0].full ?? ''))
							continue;
						temp.detail = '(...) ' + temp.label;
						if (temp.insertText?.endsWith(')') && its.some(it => it.kind === SymbolKind.Property))
							temp.insertText = temp.label, temp.kind = CompletionItemKind.Property;
						temp.commitCharacters = temp.command = temp.documentation = undefined;
					}
		}
		return items;
		function isAccessible(sym: AhkSymbol) {
			cls_scope ??= get_scope();
			if (!cls_scope)
				return false;
			const pf = sym.parent?.full;
			if (sym.access === AccessModifier.private)
				return cls_scope.full === pf;
			return (cls_base_names ??= get_base_names(cls_scope)).has(pf!);
			function get_scope() {
				({ scope } = ms ??= lex.searchScopedNode(position));
				while (scope && scope?.kind !== SymbolKind.Class)
					scope = scope.parent;
				return scope ?? false;
			}
			function get_base_names(cls: AhkSymbol) {
				const bases = [cls], set = new Set;
				while ((cls = getClassBase(cls, getLexer(cls.uri) ?? lex)!) && !bases.includes(cls))
					bases.push(cls), set.add(cls.full);
				set.delete(''), set.delete(undefined);
				return set as Set<string>;
			}
		}
	} else if (triggerCharacter === '.')
		return;

	//#region completion item in a block
	// snippet
	items.push(...completionItemCache.snippet);

	({ mod, scope } = ms ??= lex.searchScopedNode(position));
	// class cls {\nprop {\n|\n}\n}
	if (scope?.children && scope.kind === SymbolKind.Property) {
		if (token.topofline === 1)
			return [{ label: 'get', kind: CompletionItemKind.Function }, { label: 'set', kind: CompletionItemKind.Function }]
	}

	// keyword
	const keyword_start_with_uppercase = configCache.FormatOptions?.keyword_start_with_uppercase;
	const addkeyword = keyword_start_with_uppercase ? function (it: CompletionItem) {
		items.push(it = Object.assign({}, it));
		it.insertText = (it.insertText ?? it.label).replace(/(?<=^(loop\s)?)[a-z]/g, m => m.toUpperCase());
	} : (it: CompletionItem) => items.push(it);
	if (isexpr) {
		for (const it of Object.values(completionItemCache.keyword)) {
			if (it.label === 'break') break;
			expg.test(it.label) && addkeyword(it);
		}
	} else {
		const kind = CompletionItemKind.Snippet, insertTextFormat = InsertTextFormat.Snippet;
		const tab = configCache.FormatOptions?.switch_case_alignment ? '' : '\t';
		const sel_text_block = '{\n\t${TM_SELECTED_TEXT/^\\s+//}$0\n}';
		let uppercase = (s: string) => s, remove_indent = uppercase;
		if (keyword_start_with_uppercase)
			uppercase = (s: string) => s.replace(/\b[a-z](?=\w)/g, m => m.toUpperCase());
		if (configCache.FormatOptions?.switch_case_alignment)
			remove_indent = (s: string) => s.replace(/^\t/gm, '');
		for (const [label, arr] of [
			['switch', ['switch $1', remove_indent(`{\n${tab}case \${2:}:\n\t${tab}\${3:}\n${tab}default:\n\t${tab}$0\n}`)]],
			['trycatch', ['try', sel_text_block, 'catch ${2:Error} as ${3:e}', '{\n\t$0\n}']],
			...classkw.slice(ahkVersion > alpha_3 + 18 ? 0 : 1).map(s => [s, [`${s} $1`, '{\n\t$0\n}']])
		] as [string, string[]][])
			items.push({ label, kind, insertTextFormat, insertText: uppercase(arr.join(join_c)) });
		const t = { ...completionItemCache.keyword };
		items.at(-3)!.detail = t.switch?.detail;
		delete t.switch;
		for (const k in t)
			expg.test(k) && addkeyword(t[k]);
		for (const [k, v] of Object.entries({
			if: 'if $1',
			loop: 'loop $1',
			while: 'while $1',
			for: 'for $1 in $2',
			func: '${1:func}($2)',
		}))
			items.push({
				label: `${k}-block`, kind, insertTextFormat,
				insertText: uppercase(`${v}${join_c}${sel_text_block}`)
			});
	}

	// hotkey
	if (!scope && (temp = linetext.match(/^\s*(((([<>$~*!+#^]*?)(`?;|[a-z]\w+|[\x21-\x3A\x3C-\x7E]|[^\x00-\x7f]))|~?(`?;|[\x21-\x3A\x3C-\x7E]|[a-z]\w+|[^\x00-\x7f])\s*&\s*~?(`?;|[\x21-\x3A\x3C-\x7E]|[a-z]\w+|[^\x00-\x7f]))\s*(\s(up?)?)?)$/i)))
		items = items.concat(temp[8] ? { label: 'Up', kind: CompletionItemKind.Keyword } :
			completionItemCache.key.filter(it => !it.label.toLowerCase().includes('alttab')));

	const uri_dir = uri.substring(0, uri.lastIndexOf('/') + 1);
	const vv = get_global_var(lexs ??= getAllModules(lex, mod) as Lexer[], lex, uri_dir, expg);
	const uris = new Set(lexs.map(l => l.uri)), le11 = ahkVersion < alpha_3 + 8;

	// implicit import vars
	if (le11) {
		for (const n in ahkVars)
			if (expg.test(n) && !vv[n]?.children)
				vv[n] = ahkVars[n];
	} else {
		add_implicit_vars(vv, getImplicitImports(lexs, Wildcard.Import, scope, ahkVars), expg);
	}

	// local vars
	if (scope) {
		position = range.end;
		for (const [n, s] of Object.entries(lex.getScopeSymbols(scope))) {
			if (!expg.test(n)) continue;
			if (s.def && !s.is_global)
				vv[n] = s;
			else vv[n] ??= s;
		}
	}
	del_edit(vv);
	for (const n in vv)
		vars[n] = convertNodeCompletion(vv[n]);

	// auto-include
	if (configCache.AutoLibInclude) {
		const libdirs = lex.libdirs, caches: Record<string, TextEdit[]> = {};
		let exportnum = 0, line = -1, first_is_comment: boolean | undefined, cm: Token;
		let dir = lex.workspaceFolder;
		dir = (dir ? URI.parse(dir).fsPath : lex.scriptdir).toLowerCase();
		lex.includedir.forEach((v, k) => line = k);
		for (const u in libSymbols) {
			if (!uris.has(u) && (path = libSymbols[u].fsPath) && ((configCache.AutoLibInclude > 1 && libSymbols[u].islib) ||
				((configCache.AutoLibInclude & 1) && path.toLowerCase().startsWith(dir)))) {
				const max_access = uri === u ? AccessModifier.all : u.startsWith(uri_dir) ? AccessModifier.private : AccessModifier.protected;
				for (const it of libSymbols[u]) {
					expg.test(l = it.name) && (it.access ?? 0) < max_access && (vars[l.toUpperCase()] ??= (
						cpitem = convertNodeCompletion(it), exportnum++,
						cpitem.additionalTextEdits = caches[path] ??= autoinclude(path),
						cpitem.detail = `${completionitem.include(path)}\n\n${cpitem.detail ?? ''}`,
						cpitem
					));
				}
				if (exportnum > 300)
					break;
			}
		}
		function autoinclude(path: string) {
			const lp = (path = path.replace(/(\s);/g, '$1`;')).toLowerCase(), texts: string[] = [];
			let curdir = lex.scriptpath, i = 0, l = -1;
			for (const p of libdirs) {
				if (++i, lp.startsWith(p.toLowerCase())) {
					const n = basename(path);
					if (lp.endsWith('.ahk') && !libdirs.slice(0, i - 1).some(p => existsSync(join(p, n))))
						texts.push(`#Include <${relative(p, path.slice(0, -4))}>`);
					else if (i === 1)
						texts.push(`#Include %A_MyDocuments%\\AutoHotkey\\Lib\\${n}`);
					else if (i === 2)
						texts.push(`#Include %A_AhkPath%\\..\\Lib\\${n}`);
					else texts.push(`#Include %A_ScriptDir%\\Lib\\${n}`);
				}
			}
			lex.includedir.forEach((v, k) => {
				if (lp.startsWith(v.toLowerCase() + '\\')) {
					if (v.length >= curdir.length)
						l = k, curdir = v;
				} else if (!curdir)
					l = k;
			});
			l === -1 && (l = line);
			if (curdir[0] === lp[0])
				texts.push(`#Include ${relative(curdir, path)}`);
			let pos = { line: lex.document.lineCount, character: 0 }, text = `#Include ${path}`, t;
			texts.forEach(t => t.length < text.length && (text = t)), text = '\n' + text;
			if (l !== -1) {
				t = lex.document.getText({ start: { line: l, character: 0 }, end: { line: l + 1, character: 0 } });
				pos = { line: l, character: t.length };
			} else if (position.line === pos.line - 1) {
				if ((first_is_comment ??= !!((cm = lex.findToken(0)).type & TokenType.Comment) && !is_symbol_comment(cm)))
					pos = lex.document.positionAt(cm.offset + cm.length), text = '\n' + text;
				else pos.line = 0, text = text.trimStart() + '\n';
			}
			return [TextEdit.insert(pos, text)];
		}
	}

	if (ahkWinapi && !uris.has(ahkWinapi.uri) && lexs.some(l => l.winapi))
		for (const n in temp = ahkWinapi.declaration)
			expg.test(n) && (vars[n] ??= convertNodeCompletion(temp[n]));

	// constant
	if (!isexpr && kind !== SymbolKind.Event) {
		if (triggerKind === CompletionTriggerKind.Invoked && text.length > 2 && text.includes('_') || /[A-Z]{2,}/.test(text))
			for (const it of completionItemCache.constant)
				expg.test(it.label) && items.push(it);
	}
	items = items.concat(Object.values(vars) as CompletionItem[]);
	if (kindSortChar.length)
		for (const it of items)
			it.sortText = kindSortChar[it.kind!];
	return items;
	//#endregion

	//#region utils
	function is_symbol_comment(tk: Token) {
		if (tk.symbol)
			return tk.symbol;
		let t;
		const nk = lex.tokens[tk.next_token_offset];
		if (nk && (((t = nk.symbol)?.detail ?? (t = lex.tokens[nk.next_token_offset]?.symbol)?.detail) !== undefined))
			return t;
	}
	function add_classes(typedef = false) {
		let n, s, t;
		const mods = getAllModules(lex, lex.inDirectiveModule(position));
		mods.push(ahkModule);
		for (const m of mods)
			for ([n, s] of Object.entries(m.declaration))
				if (((s as Variable).alias_to ?? s).kind === SymbolKind.Class && expg.test(n))
					vars[n] ??= items.push(convertNodeCompletion(s));
		if (!typedef) return;
		for (const m of mods as Lexer[])
			for (n in t = m.typedef)
				if ((s = t[n]).kind === SymbolKind.TypeParameter && s.type_annotations &&
					(s = s.type_annotations[0] as AhkSymbol).kind === SymbolKind.Class && expg.test(n))
					vars[n] ??= items.push(convertNodeCompletion(s));

	}
	// kind: 1 lib; 2 module
	async function add_paths(only_folder = false, ext_re?: RegExp, dirs = [lex.scriptdir],
		kind = 0, path?: string, trail = '') {
		if (process.env.BROWSER)
			return;
		path ??= token.content.substring(token.type === TokenType.String ? 1 : 0,
			(offset ??= lex.document.offsetAt(position)) - token.offset);
		if (/[*?"<>|\t]/.test(path))
			return;
		let cache: Set<string> | undefined, suf = '', ll;
		const sp = path.replace(/`(.)/g, '$1').replace(/[^\\/]+$/, m => (suf = m, ''));
		const slash = sp.endsWith('/') ? '/' : '\\', re = makeSearchRegExp(suf);
		const command = { title: 'Trigger Suggest', command: 'editor.action.triggerSuggest' };
		const range = !isIdentifier(suf) ? {
			start: {
				line: position.line,
				character: position.character - suf.length
			},
			end: position
		} : undefined;
		const set_folder_text = range ? (item: CompletionItem, newText: string) => (item.textEdit = { newText, range }) :
			(item: CompletionItem, newText: string) => item.insertText = newText;
		const set_file_text = range || trail ? set_folder_text : undefined;
		if (sp.includes(':'))
			dirs.length = 1;
		if (dirs.length > 1)
			cache = new Set;
		for (const dir of dirs) {
			try {
				if ((await is_file(path = resolve(dir, sp))) !== false)
					continue;
				for await (const ent of await opendir(path)) {
					let label = ent.name;
					if (!re.test(label))
						continue;
					if (ent.isDirectory()) {
						if (cache?.has(ll = `${label.toUpperCase()}`))
							continue;
						else cache?.add(ll!);
						if (kind === 2) {
							if (!isIdentifier(label) || !(await is_file(`${path}/${label}/__Init.ahk`)))
								continue;
							cpitem = { label, kind: CompletionItemKind.Folder };
						} else {
							label = label.replace(/(`|(?<= );)/g, '`$1');
							set_folder_text(cpitem = { label, command, kind: CompletionItemKind.Folder }, label + slash);
						}
					} else if (only_folder || ext_re?.test(label) === false ||
						kind && (label = label.slice(0, -4), kind === 2 && !isIdentifier(label)) ||
						cache?.has(ll = label.toLowerCase()))
						continue;
					else {
						cache?.add(ll!);
						label = label.replace(/(`|(?<= );)/g, '`$1');
						cpitem = { label, kind: CompletionItemKind.File };
						set_file_text?.(cpitem, label + trail);
					}
					items.push(cpitem);
				}
			} catch { }
		}
	}
	async function is_file(path: string) {
		try {
			return !(await stat(path)).isDirectory();
		} catch { return; }
	}
	async function add_dllexports() {
		if (process.env.BROWSER)
			return;
		offset ??= lex.document.offsetAt(position);
		let pre = token.content.substring(1, offset - token.offset), suf = '', t;
		const docs = [lex], ls: Record<string, unknown> = {};
		for (const u in lex.relevance)
			(t = getLexer(u)) && docs.push(t);
		pre = pre.replace(/`(.)/g, '$1').replace(/[^\\/]+$/, m => (suf = m, ''));
		const expg = makeSearchRegExp(suf), kind = CompletionItemKind.Function;
		const range = !isIdentifier(suf) ? {
			start: {
				line: position.line,
				character: position.character - suf.length
			},
			end: position
		} : undefined;
		const file2item = (label: string) => {
			label = label.replace(/(`|(?<= );)/g, '`$1');
			cpitem = { label, kind: CompletionItemKind.File };
			if (range) cpitem.textEdit = { range, newText: `${label}\\` };
			else cpitem.insertText = `${label}\\`;
			return cpitem;
		}
		if (!pre) {
			docs.forEach(d => d.dllpaths.forEach(file =>
				expg.test(file = file.replace(/^.*[\\/]/, '')) &&
				(ls[file.toUpperCase()] ??= items.push(file2item(file.replace(/\.dll$/i, ''))))));
			try {
				let file;
				for await (const ent of await opendir('C:\\Windows\\System32'))
					/\.(dll|ocx|cpl)$/i.test(file = ent.name) && expg.test(file) &&
						(ls[file.toUpperCase()] ??= items.push(file2item(file.replace(/\.dll$/i, ''))));
			} catch { }
			for (const label of winapis)
				expg.test(label) && items.push({ label, kind });
		} else {
			await add_paths(false, /\.(dll|ocx|cpl)$/i);
			if (pre.endsWith('/') || pre.endsWith(':\\'))
				return;
			const dlls = new Set<string>;
			let l = pre.slice(0, -1).replaceAll('\\', '/').toLowerCase(), onlyfile = true;
			if (!/\.\w+$/.test(l))
				l += '.dll';
			if (l.includes(':'))
				dlls.add(l);
			else if (l.includes('/'))
				dlls.add(lex.scriptpath + (l.startsWith('/') ? l : `/${l}`));
			else {
				l = `/${l}`;
				docs.forEach(d => d.dllpaths.forEach(path => {
					if ((path = path.toLowerCase()).endsWith(l))
						dlls.add(path), onlyfile = false;
				}));
				if (onlyfile) {
					dlls.add(l.substring(1));
					docs.forEach(d => dlls.add(d.scriptpath + l));
				}
			}
			for (const label of await utils.getDllExport?.(dlls, true) ?? [])
				expg.test(label) && items.push({ label, kind });
		}
	}
	async function import_items(tk?: Token, from?: string) {
		let tt = token.previous_token, mod;
		if (!tk)
			mod = true;
		else if (tt === tk) {
			if (token.type === TokenType.Identifier)
				mod = true, items.push({ label: 'export', kind: CompletionItemKind.Keyword });
			else mod = token.type === TokenType.String;
		} else if (tt?.previous_token === tk)
			mod = (token.type === TokenType.Identifier || token.type === TokenType.String) &&
				tt.content.toLowerCase() === 'export';
		else if (tt?.paraminfo?.offset !== tk.next_token_offset)
			mod = false;
		if (mod === false) {
			if (!token.prefix_is_whitespace && tt?.content === '*')
				tt = tt.previous_token;
			if (tt?.previous_token === tk)
				return mod_opts;
			return;
		}
		if (!mod) {
			mod = lex.importMod?.[from?.toUpperCase()!];
			if (!mod)
				return;
			const ms = mod.modules ?? [mod];
			for (const v of Object.values(add_implicit_vars(get_global_var(ms, lex,
				uri.substring(0, uri.lastIndexOf('/') + 1), expg),
				getImplicitImports(ms, Wildcard.Export), expg)))
				add_item(v.name, getCompletionKind(v) ?? CompletionItemKind.Variable);
			return items;
		}
		const is_id = token.type !== TokenType.String;
		let path = token.content.substring(is_id ? 0 : 1,
			(offset ??= lex.document.offsetAt(position)) - token.offset);
		if (is_id || !path || isIdentifier(path)) {
			for (const l of traverseRelevance(lex))
				for (const m of Object.values(l.module ?? {}))
					add_item(m.name, CompletionItemKind.Module);
			['AHK', '__Main', '__Init'].forEach(n => add_item(n, CompletionItemKind.Module));
		} else if (path.endsWith(':')) {
			if ((mod = lex.importMod?.[path.toUpperCase()])) {
				for (let m of mod.modules ?? [mod])
					for (m of Object.values((m as Lexer).module ?? {}))
						add_item(m.name, CompletionItemKind.Module);
				return items;
			}
		}
		const dirs = getImportPath(lex);
		await add_paths(false, is_id ? /\.ahk$/i : /\.(ahk2?|ah2)$/i, dirs, is_id ? 2 : 0, path);
		return items;
	}
	function add_texts() {
		for (const it of completionItemCache.text) {
			if (expg.test(it.label))
				vars[it.label.toUpperCase()] = true, items.push(it);
		}
		for (const u in lex.getRelevance(undefined, true))
			for (const t in (temp = getLexer(u)?.texts))
				expg.test(t) && add_item(temp[t], CompletionItemKind.Text);
	}
	function add_item(label: string, kind: CompletionItemKind) {
		if (vars[l = label.toUpperCase()])
			return false;
		items.push(cpitem = { label, kind });
		return vars[l] = true;
	}
	function at_edit_pos(it: AhkSymbol) {
		return it.selectionRange.end.line === line && character === it.selectionRange.end.character;
	}
	function del_edit(obj: Record<string, AhkSymbol>) {
		const n = word.toUpperCase(), t = obj[n];
		if (!t || (t.uri ?? lex.uri) !== lex.uri || !at_edit_pos(t)) return;
		delete obj[n];
	}
	function set_ci_classinfo(ci: CompletionItem, cls?: AhkSymbol) {
		const name = cls?.full;
		if (!name) {
			ci.sortText = ` ${kindSortChar[ci.kind!] ?? ''}`;
			return;
		}
		ci.sortText = `${clsindex[name] ?? name} ${kindSortChar[ci.kind!] ?? ''}`;
		ci.labelDetails = { description: name };
	}

	function convertNodeCompletion(info: AhkSymbol): CompletionItem {
		const ci = CompletionItem.create(info.name);
		switch (info.kind) {
			case SymbolKind.Method:
				set_ci_classinfo(ci, info.parent);
			// fall through
			case SymbolKind.Function:
				ci.kind = info.kind === SymbolKind.Method ? CompletionItemKind.Method : CompletionItemKind.Function;
				if (configCache.CompleteFunctionParens) {
					const fn = info as FuncNode;
					if (right_is_paren)
						ci.command = { title: 'cursorRight', command: 'cursorRight' };
					else if (fn.params.length) {
						ci.command = { title: 'Trigger Parameter Hints', command: 'editor.action.triggerParameterHints' };
						ci.insertText = ci.label + '($0)', ci.insertTextFormat = InsertTextFormat.Snippet;
					} else ci.insertText = ci.label + '()';
				} else
					ci.commitCharacters = commitCharacters.Function;
				ci.detail = info.full;
				break;
			case SymbolKind.Variable:
				ci.kind = CompletionItemKind.Variable;
				if (info.selectionRange === ZERO_RANGE) {
					ci.detail = info.detail;
					return ci;
				}
				break;
			case SymbolKind.Class:
				ci.kind = CompletionItemKind.Class, ci.commitCharacters = commitCharacters.Class;
				ci.detail = 'class ' + (info.full || ci.label); break;
			case SymbolKind.Field:
				ci.kind = CompletionItemKind.Field, ci.label = ci.insertText = ci.label.slice(0, -1);
				return ci;
			case SymbolKind.Property: {
				ci.kind = CompletionItemKind.Property, ci.detail = info.full;
				set_ci_classinfo(ci, info.parent);
				const prop = info as Property;
				if (configCache.CompleteFunctionParens)
					if (right_is_paren)
						ci.command = { title: 'cursorRight', command: 'cursorRight' };
					else if (!prop.call && prop.get?.params.length)
						ci.insertTextFormat = InsertTextFormat.Snippet, ci.insertText = ci.label + '[$0]';
				break;
			}
			case SymbolKind.Module:
				ci.kind = CompletionItemKind.Module;
				break;
			case SymbolKind.TypeParameter:
				ci.kind = CompletionItemKind.TypeParameter;
				return ci;
			default:
				ci.kind = CompletionItemKind.Text;
				return ci;
		}
		if (info.tags)
			ci.tags = info.tags;
		const value = getSymbolDetail(info, lex);
		if (value)
			ci.documentation = value;
		return ci;
	}
	//#endregion
}

function add_implicit_vars(vars: Record<string, AhkSymbol>, implicit: typeof vars, re: RegExp) {
	for (const n in implicit)
		if (re.test(n))
			if (vars[n]?.def === undefined)
				vars[n] = implicit[n];
			else vars[n] ??= implicit[n];
	return vars;
}

function get_global_var(lexs: Module[], lex: Lexer, dir: string, re: RegExp) {
	const vars: Record<string, Variable> = {};
	for (const l of lexs) {
		const u = l.uri ?? '', max_access = l === lex ? AccessModifier.all : u.startsWith(dir) ? AccessModifier.private : AccessModifier.protected;
		const { d } = l as Lexer;
		for (const [n, s] of Object.entries(l.declaration)) {
			const v = vars[n];
			if (v) {
				if (v.kind !== SymbolKind.Variable || v.decl && s.kind === SymbolKind.Variable)
					if (!d) continue;
			} else if ((s.access ?? 0) >= max_access)
				continue;
			vars[n] = s;
		}
	}
	return Object.fromEntries(Object.entries(vars).filter(t => re.test(t[0])));
}

function getCompletionKind(sym: AhkSymbol) {
	switch (sym.kind) {
		case SymbolKind.Module: return CompletionItemKind.Module;
		case SymbolKind.Class: return CompletionItemKind.Class;
		case SymbolKind.Function: return CompletionItemKind.Function;
		case SymbolKind.Variable: return CompletionItemKind.Variable;
	}
}