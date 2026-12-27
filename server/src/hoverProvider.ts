import { CancellationToken, Hover, HoverParams } from 'vscode-languageserver';
import {
	AhkSymbol, ClassNode, FuncNode, Lexer, Maybe, ScopeType, SemanticTokenTypes, SymbolKind, Variable,
	findSymbols, generateTypeAnnotation, getClassBase, getClassConstructor, getClassMember, getLexer,
	getOverloads, getSymbolDetail, hoverCache, joinTypes, lexers, resolveVarAlias, transformSignature
} from './common';


export async function hoverProvider(params: HoverParams, token: CancellationToken): Promise<Maybe<Hover>> {
	if (token.isCancellationRequested) return;
	const uri = params.textDocument.uri.toLowerCase(), lex = Lexer.curr = lexers[uri];
	const context = lex?.getContext(params.position), hover: { kind?: 'ahk2', value: string }[] = [];
	let t;
	if (!context)
		return;
	if (context.kind === SymbolKind.Null) {
		if (context.token.semantic?.type !== SemanticTokenTypes.variable) {
			t = context.token;
			if ((t = hoverCache[(t.hover_word || t.content).toLowerCase()]))
				return t[1];
		}
		return;
	}
	let nodes = findSymbols(lex, context)?.map(it => {
		let { node } = it;
		if ((node as Variable).from !== undefined) {
			if (it.node !== (node = resolveVarAlias(node as Variable)))
				return { node, uri: node.uri!, scope_type: ScopeType.Global };
		}
		return it;
	});
	if (!nodes?.length)
		return;
	const set = [] as AhkSymbol[];
	nodes = nodes.filter(it => !set.includes(it.node) && set.push(it.node));
	if (nodes.length > 1) {
		for (t of nodes)
			(t = (t.node as FuncNode).full) && hover.push({ kind: 'ahk2', value: t });
	} else {
		const ll = getLexer(nodes[0].uri) ?? lex;
		if ((context.kind === SymbolKind.Method && !context.text || context.token.callsite)) {
			let { node: s, parent: p } = nodes[0];
			if (s.kind === SymbolKind.Class) {
				const r = getClassConstructor(s as ClassNode, ll);
				if (r)
					({ node: s, cls: p } = r);
			} else if ((s as FuncNode).construct !== undefined && (p = (p as ClassNode)?.prototype))
				s = getClassMember(ll, p, (s as FuncNode).construct || '__new', true) ?? s;
			if (p) s = transformSignature(s, p);
			nodes[0].node = s;
		}
		const { node, scope_type } = nodes[0], fn = node as FuncNode;
		if (node.kind === SymbolKind.Class && !fn.full?.startsWith('(')) {
			let base: AhkSymbol | undefined = (node as ClassNode).prototype ?? node;
			for (const bs = [base]; base?.full === node.full;)
				if (bs.includes(base = getClassBase(base!, ll)!))
					break;
				else bs.push(base);
			const e = base?.full ? ` extends ${base.full}` : '';
			hover.push({ kind: 'ahk2', value: `class ${(fn.full || node.name)}${e}` });
		} else if (fn.full) {
			if (fn.param_def_len === fn.full.length - fn.full.indexOf('(', fn.name ? 1 : 0))
				fn.full += ` => ${generateTypeAnnotation(fn, ll) || 'void'}`;
			let s = fn.full;
			const overloads = getOverloads(fn);
			if (overloads) {
				let n = 0;
				for (const f of overloads)
					if (f.params[0]?.kind === SymbolKind.String)
						n++;
					else s += `\n${f.full}`;
				if (n) s += ` (+${n} overload${n > 1 ? 's' : ''})`;
			}
			if (fn.has_this_param as unknown === 1)
				s = s.replaceAll(/.\(\)?/gm, s => s.at(-1) === ')' ? s.slice(0, -1) + 'this)' : s + 'this, ');
			hover.push({ kind: 'ahk2', value: s });
		}

		let md = getSymbolDetail(node, ll);
		if (typeof md === 'string')
			md = md && ('```plaintext\n' + md + '\n```');
		else md = md.value;
		if ((node as Variable).is_param) {
			if (!md.startsWith('*@param* '))
				md = `*@param* \`${node.name}\`${(t = joinTypes(node.type_annotations)) && `: *\`${t}\`*`}\n___\n${md}`;
			else md = md.replace(/\n|(?<=`\*?) — /, '\n___\n');
		} else if (node.kind === SymbolKind.Variable) {
			const kind = scope_type! >= ScopeType.Global ? '*@global*' : node.static ? '*@static*' : '*@local*';
			md = `${kind} \`${node.name}\`${(t = joinTypes(node.type_annotations)) && `: *\`${t}\`*`}\n___\n${md}`;
		} else if (node.kind === SymbolKind.Property) {
			t = node.children ? generateTypeAnnotation(node, ll) : joinTypes(node.type_annotations);
			if (!hover.length) {
				if (!md.startsWith('*@property* '))
					hover.push({ value: `*@property* \`${node.name}\`${t && `: *\`${t}\`*`}` });
			} else if (t)
				hover[0].value += `: ${t}`;
		}
		md && hover.push({ value: (hover.length ? '___\n' : '') + md });
	}
	return {
		contents: {
			kind: 'markdown',
			value: hover.map(it => it.kind === 'ahk2' ?
				'```ahk2\n' + it.value + '\n```' : it.value).join('\n\n')
		}
	};
}