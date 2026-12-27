import { CancellationToken, InlayHint, InlayHintParams } from 'vscode-languageserver';
import { ClassNode, configCache, escape_str, FuncNode, getClassConstructor, getClassMember, getLexer, getOverloads, getSymbolInfo, lexers, matchOverloads, resolveVarAlias, SymbolKind, Token, TokenType, transformSignature } from './common';

export function inlayHintProvider(params: InlayHintParams, token?: CancellationToken) {
	const { ParameterNames, SuppressWhenArgumentMatchesName } = configCache.InlayHints ?? {};
	const { range, textDocument: { uri } } = params;
	const lex = lexers[uri.toLowerCase()];
	if (!lex || !ParameterNames || token?.isCancellationRequested) return;
	const result: InlayHint[] = [], { document, tokens } = lex;
	const start = document.offsetAt(range.start);
	const end = document.offsetAt(range.end);
	lex.symbolInformation ?? getSymbolInfo(lex);
	for (const tk of Object.values(lex.tokens)) {
		if (tk.offset < start)
			continue;
		if (tk.offset > end)
			break;
		if (tk.callsite)
			paramNames(tk);
	}
	return result;
	function paramNames(tk: Token) {
		const { paraminfo: pi, that } = tk.callsite!;
		if (!pi?.count || !tk.definition) return;
		let node = resolveVarAlias(tk.definition) as FuncNode, params;
		if (node?.kind === SymbolKind.Class) {
			const r = getClassConstructor(node as unknown as ClassNode);
			if (!r) return;
			node = transformSignature(r.node, r.cls);
		} else {
			let p, t;
			if ((node as FuncNode).construct !== undefined && (p = (that as ClassNode)?.prototype)) {
				if ((t = getClassMember(lex, p, (node as FuncNode).construct || '__new', true)))
					node = t as FuncNode;
				else p = that;
			}
			if ((p ??= that))
				node = transformSignature(node, p);
		}
		if (!(params = node?.params)) return;
		let { count, miss: arr } = pi, ll = getLexer(node.uri), n;
		for (arr = [...arr]; (n = arr.pop()) === --count;);
		(arr = [pi.offset, ...pi.comma]).length = ++count;
		if (!count) return;
		let ol = getOverloads(node), fi = 0;
		if (node.has_this_param as unknown === 1) {
			const tk = tokens[tokens[arr.shift()!].next_token_offset];
			fi = 1;
			if (!SuppressWhenArgumentMatchesName || tk.type !== TokenType.Identifier || tk.content.toLowerCase() !== 'this')
				result.push({
					label: 'this:', paddingRight: true,
					position: tk.pos ??= document.positionAt(tk.offset),
				});
		}
		if (ol) {
			n = matchOverloads(ol = [node, ...ol], fi, lex, pi, count);
			if (n !== undefined)
				params = ol[n].params;
		}
		let p = params.at(-1), fc, pc, param, i = 0, ppi = Infinity;
		if (p?.arr === 2) {
			pc = params.length, ppi = p.index!;
			fc = pc % 2 !== p.data;
			n = fc ? 2 : 1;
		}
		for (const o of arr) {
			const tk = tokens[tokens[o].next_token_offset];
			if (i >= ppi) {
				let ii = Math.min(i, pc! - 1);
				if (ii === pc! - 1) {
					if ((!(i % 2 !== p!.data) || ++ii && fc) && i >= pi.count - n!)
						if (i === pi.count - 1 || ii - n! !== pc! - 2)
							ii -= n!;
				} else if (i < pi.count - n! && !params[ii + n!]?.name.length)
					ii += n!;
				param = params[ii] ?? p;
				if (param.arr === 2)
					param = params[param.index! - (pc === ii ? 1 : 2)];
			} else param = params[i];
			if (i++, !param?.name)
				break;
			if (SuppressWhenArgumentMatchesName &&
				(tk.next_token_offset === arr[i] || tk.offset + tk.length === pi.end)) {
				if (param.kind === SymbolKind.String) {
					if (tk.type === TokenType.String &&
						escape_str(param.name).toLowerCase() === escape_str(tk.content).toLowerCase())
						continue;
				} else if (tk.type === TokenType.Identifier && param.name.toLowerCase() === tk.content.toLowerCase())
					continue;
			}
			result.push({
				label: ll ? [{
					value: param.name, location: { uri: ll.document.uri, range: param.selectionRange }
				}, { value: ':' }] : param.name + ':',
				paddingRight: true, position: tk.pos ??= document.positionAt(tk.offset),
			});
		}
	}
}