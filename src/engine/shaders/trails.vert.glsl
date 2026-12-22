attribute float aSide;
attribute float aEnergy;
attribute float aLine;
attribute float aDist;

uniform float uTime;
uniform float uLineWidth;
uniform float uBeat;

varying float vSide;
varying float vEnergy;
varying float vLine;
varying float vPulse;

void main(){
  // 取世界空间相机右向量，把中心线展成始终面向相机的 billboard ribbon；
  // 历史点只存中心线，相机移动时无需回写旧数据
  vec3 right = normalize(vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]));
  float width = uLineWidth * (1.0 + uBeat * 0.45 + aEnergy * 0.55);
  vec3 p = position + right * aSide * width;
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);

  vSide = aSide;
  vEnergy = aEnergy;
  vLine = aLine;
  // 沿路径累计距离驱动的流动脉冲：只是特效，不做沿长度的淡出
  vPulse = 0.5 + 0.5 * sin(aDist * 2.4 - uTime * 3.1 + aLine * 1.7);
}
