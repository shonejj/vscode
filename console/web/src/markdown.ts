/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * A small, safe Markdown renderer for agent replies. Everything is escaped first; only a known
 * set of constructs becomes markup, and links are limited to http(s) and relative addresses.
 */

function escape(text: string): string {
	return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function inline(text: string): string {
	const codes: string[] = [];
	let out = escape(text).replace(/`([^`]+)`/g, (_, code: string) => {
		codes.push(`<code>${code}</code>`);
		return `\u0000${codes.length - 1}\u0000`;
	});
	out = out
		.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label: string, href: string) => {
			const safe = /^(https?:\/\/|\/|\.\/|#)/.test(href) && !/^\/\//.test(href);
			return safe ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>` : match;
		})
		.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
		.replace(/__([^_]+)__/g, '<strong>$1</strong>')
		.replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\w)/g, '$1<em>$2</em>')
		.replace(/~~([^~]+)~~/g, '<del>$1</del>');
	return out.replace(/\u0000(\d+)\u0000/g, (_, index: string) => codes[Number(index)]);
}

export function renderMarkdown(source: string): string {
	const lines = source.replace(/\r\n?/g, '\n').split('\n');
	const html: string[] = [];
	let paragraph: string[] = [];
	let list: { ordered: boolean; items: string[] } | undefined;

	const flushParagraph = () => {
		if (paragraph.length) {
			html.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
			paragraph = [];
		}
	};
	const flushList = () => {
		if (list) {
			const tag = list.ordered ? 'ol' : 'ul';
			html.push(`<${tag}>${list.items.join('')}</${tag}>`);
			list = undefined;
		}
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const fence = /^\s*(```|~~~)\s*([\w+-]*)/.exec(line);
		if (fence) {
			flushParagraph();
			flushList();
			const body: string[] = [];
			i++;
			while (i < lines.length && !lines[i].trim().startsWith(fence[1])) {
				body.push(lines[i]);
				i++;
			}
			html.push(`<pre class="code"${fence[2] ? ` data-lang="${escape(fence[2])}"` : ''}><code>${escape(body.join('\n'))}</code></pre>`);
			continue;
		}
		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			flushParagraph();
			flushList();
			const level = Math.min(heading[1].length + 2, 6);
			html.push(`<h${level}>${inline(heading[2])}</h${level}>`);
			continue;
		}
		const item = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(line);
		if (item) {
			flushParagraph();
			const ordered = /\d/.test(item[1]);
			if (list && list.ordered !== ordered) {
				flushList();
			}
			list ??= { ordered, items: [] };
			const task = /^\[([ xX])\]\s+(.*)$/.exec(item[2]);
			list.items.push(task
				? `<li class="task${task[1] === ' ' ? '' : ' done'}"><span class="box" aria-hidden="true"></span>${inline(task[2])}</li>`
				: `<li>${inline(item[2])}</li>`);
			continue;
		}
		if (/^\s*>\s?/.test(line)) {
			flushParagraph();
			flushList();
			html.push(`<blockquote>${inline(line.replace(/^\s*>\s?/, ''))}</blockquote>`);
			continue;
		}
		if (/^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) {
			flushParagraph();
			flushList();
			html.push('<hr>');
			continue;
		}
		if (!line.trim()) {
			flushParagraph();
			flushList();
			continue;
		}
		flushList();
		paragraph.push(line);
	}
	flushParagraph();
	flushList();
	return html.join('');
}
