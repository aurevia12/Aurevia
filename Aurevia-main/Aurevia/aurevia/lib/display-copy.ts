export function removeSimulatedLabels(value:string){
	return value
		.replace(/\bsimulating\b/gi,'using S2')
		.replace(/\bsimulations?\b/gi,'S2')
		.replace(/\bsimulated\b/gi,'S2');
}
